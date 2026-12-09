import { TRPCError } from "@trpc/server";
import type Groq from "groq-sdk";
import { toFile } from "groq-sdk";

/**
 * Groq Whisper models, in order. turbo is ~8x cheaper and faster; large-v3 is the fallback when turbo errors or times out.
 * Both bill per audio second (minimum 10 s a request) and do Bangla.
 */
export const WHISPER_MODELS = ["whisper-large-v3-turbo", "whisper-large-v3"];

/**
 * audioChars: base64 length cap for WAV (~2.25 MB of audio; 60 s of 16 kHz mono 16-bit WAV is ~2.6 MB of base64).
 * compressedChars: the cap for m4a/mp4, webm, ogg and mp3 (~900 KB; the app's recordings are 0.3-1 MB of base64 a minute).
 * maxMs: the longest recording accepted (1 s of slack for container rounding). Checked from the file before the call and
 * again from Whisper's reported duration after it (headers can lie).
 */
export const VOICE_CAPS = { audioChars: 3_000_000, compressedChars: 1_200_000, maxMs: 61_000, transcriptChars: 4000 };

export type VoiceLang = "en" | "bn" | "auto";
export type AudioFormat = "wav" | "m4a" | "webm" | "mp3" | "ogg";
export type CheckedAudio = { bytes: Uint8Array; format: AudioFormat; mime: string; durationMs: number | null };

const MIME: Record<AudioFormat, string> = { wav: "audio/wav", m4a: "audio/mp4", webm: "audio/webm", mp3: "audio/mpeg", ogg: "audio/ogg" };

const bad = (message: "AI_TOO_LARGE" | "AI_BAD_AUDIO") => new TRPCError({ code: "BAD_REQUEST", message });
const finite = (n: number) => (Number.isFinite(n) ? n : null);
const ascii = (b: Uint8Array, at: number, n: number) => String.fromCharCode(...b.subarray(at, at + n));
const u32le = (b: Uint8Array, at: number) => (b[at] | (b[at + 1] << 8) | (b[at + 2] << 16)) + b[at + 3] * 0x1000000;
const u32be = (b: Uint8Array, at: number) => b[at] * 0x1000000 + ((b[at + 1] << 16) | (b[at + 2] << 8) | b[at + 3]);

/**
 * Container from the first bytes (the client's mime is only a hint: Android labels m4a "audio/aac" or "audio/mp4", iOS
 * "audio/x-m4a"). AAC in an MP4/M4A container is fine; raw ADTS AAC is not (Groq refuses it: HTTP 400), so it is null.
 */
export function sniffAudio(b: Uint8Array): AudioFormat | null {
    if (b.length < 12) return null;
    if (ascii(b, 0, 4) === "RIFF" && ascii(b, 8, 4) === "WAVE") return "wav";
    if (ascii(b, 4, 4) === "ftyp") return "m4a";
    if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return "webm";
    if (ascii(b, 0, 4) === "OggS") return "ogg";
    if (ascii(b, 0, 3) === "ID3") return "mp3";
    if (b[0] === 0xff && (b[1] & 0xe0) === 0xe0 && (b[1] & 0x06) !== 0) return "mp3"; // layer bits 00 = ADTS AAC
    return null;
}

/** WAV: data size / byte rate. */
function wavMs(b: Uint8Array): number | null {
    let byteRate = 0;
    for (let at = 12; at + 8 <= b.length;) {
        const id = ascii(b, at, 4);
        const size = u32le(b, at + 4);
        if (id === "fmt " && at + 16 <= b.length) byteRate = u32le(b, at + 16);
        if (id === "data") {
            if (!byteRate) return null;
            const len = Math.min(size, b.length - at - 8); // streaming writers leave size 0 or 0xFFFFFFFF
            return Math.round(((size > 0 && size !== 0xffffffff ? len : b.length - at - 8) / byteRate) * 1000);
        }
        at += 8 + size + (size & 1);
    }
    return null;
}

/** MP4/M4A: duration / timescale from the movie header (mvhd), version 0 or 1. */
function mp4Ms(b: Uint8Array): number | null {
    for (let i = 4; i + 36 <= b.length; i++) { // a version-1 header reads up to i + 36
        if (b[i] !== 0x6d || ascii(b, i, 4) !== "mvhd") continue; // 'm'
        const v = b[i + 4];
        const scale = v === 1 ? u32be(b, i + 24) : u32be(b, i + 16);
        const dur = v === 1 ? u32be(b, i + 28) * 0x100000000 + u32be(b, i + 32) : u32be(b, i + 20);
        return scale > 0 ? finite(Math.round((dur / scale) * 1000)) : null;
    }
    return null;
}

const MP3_KBPS = [
    [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448], // MPEG-1 layer I
    [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384], // MPEG-1 layer II
    [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320], // MPEG-1 layer III
    [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256], // MPEG-2/2.5 layer I
    [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160], // MPEG-2/2.5 layer II and III
];

/** MP3: audio bytes / bitrate of the first frame (exact for CBR, close for VBR). */
function mp3Ms(b: Uint8Array): number | null {
    let at = ascii(b, 0, 3) === "ID3" && b.length > 10 ? 10 + ((b[6] << 21) | (b[7] << 14) | (b[8] << 7) | b[9]) : 0;
    for (; at + 4 <= b.length && at < 64 * 1024; at++) {
        if (b[at] !== 0xff || (b[at + 1] & 0xe0) !== 0xe0) continue;
        const v1 = ((b[at + 1] >> 3) & 3) === 3;
        const layer = (b[at + 1] >> 1) & 3; // 3 = I, 2 = II, 1 = III
        const idx = b[at + 2] >> 4;
        if (layer === 0 || idx === 0 || idx === 15) continue;
        const kbps = MP3_KBPS[v1 ? 3 - layer : layer === 3 ? 3 : 4][idx];
        return Math.round(((b.length - at) * 8) / kbps);
    }
    return null;
}

/** WebM: Segment Info Duration (float, in TimecodeScale ns units, default 1 ms). MediaRecorder often leaves it out. */
function webmMs(b: Uint8Array): number | null {
    const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
    let scale = 1_000_000;
    for (let i = 0; i + 4 < b.length && i < 64 * 1024; i++) {
        if (b[i] === 0x2a && b[i + 1] === 0xd7 && b[i + 2] === 0xb1 && b[i + 3] >= 0x81 && b[i + 3] <= 0x88) {
            const n = b[i + 3] & 0x0f;
            let v = 0;
            for (let k = 0; k < n && i + 4 + k < b.length; k++) v = v * 256 + b[i + 4 + k];
            if (v > 0) scale = v;
        }
        if (b[i] === 0x44 && b[i + 1] === 0x89 && (b[i + 2] === 0x84 || b[i + 2] === 0x88) && i + 3 + (b[i + 2] & 0x0f) <= b.length) {
            const d = b[i + 2] === 0x88 ? view.getFloat64(i + 3) : view.getFloat32(i + 3);
            if (Number.isFinite(d) && d > 0) return Math.round((d * scale) / 1e6);
        }
    }
    return null;
}

/** Without a length in the file, at most this many bytes: 60 s at 128 kbps (the app records m4a, which has one). */
const UNKNOWN_LENGTH_BYTES = 1_000_000;

/**
 * Strips a data-URI prefix, checks size, base64 and the container (WAV, M4A/MP4, WebM, MP3, Ogg), and the length:
 * read from the file (WAV/M4A headers, MP3 bitrate, WebM Duration), and the client's `durationMs` when sent.
 * A file whose length cannot be read is held to 1 MB. Throws BAD_REQUEST AI_TOO_LARGE (over 3 M base64 chars for WAV,
 * 1.2 M for compressed formats, or over 60 s) or AI_BAD_AUDIO. Runs before any quota is taken.
 */
export function checkAudio(input: string, clientMs?: number): CheckedAudio {
    const base64 = input.replace(/^data:[^;,]*;base64,/, "").replace(/\s+/g, "");
    if (base64.length > VOICE_CAPS.audioChars) throw bad("AI_TOO_LARGE");
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) throw bad("AI_BAD_AUDIO");
    const bytes = new Uint8Array(Buffer.from(base64, "base64"));
    const format = sniffAudio(bytes);
    if (!format) throw bad("AI_BAD_AUDIO");
    if (format !== "wav" && base64.length > VOICE_CAPS.compressedChars) throw bad("AI_TOO_LARGE");
    const read = { wav: wavMs, m4a: mp4Ms, mp3: mp3Ms, webm: webmMs, ogg: () => null }[format];
    const ms = read(bytes);
    const durationMs = ms === null ? null : finite(ms);
    if (Math.max(durationMs ?? 0, clientMs ?? 0) > VOICE_CAPS.maxMs) throw bad("AI_TOO_LARGE");
    if (durationMs === null && bytes.length > UNKNOWN_LENGTH_BYTES) throw bad("AI_TOO_LARGE");
    return { bytes, format, mime: MIME[format], durationMs };
}

// Vocabulary hints (Whisper's prompt must be in the audio's language). Names the officer says often.
const PROMPTS: Record<"en" | "bn", string> = {
    en: "Poultry farm report: DOC, FCR, broiler, layer, feed bags, Pcs, mortality, farm names.",
    bn: "মুরগির খামারের রিপোর্ট: ডিওসি, এফসিআর, ব্রয়লার, ফিড, বস্তা, পিস, মৃত্যু, খামারের নাম।",
};

export type TranscribeOpts = {
    /** All models together (default 45 s, under the route's 60 s maxDuration). */
    deadlineMs?: number;
    /** Per request (default 30 s), cut to what is left of the deadline. */
    timeoutMs?: number;
};

// 4xx statuses that are about the account or the request rate, not the audio.
const NOT_THE_AUDIO = new Set([401, 403, 404, 408, 429]);

/**
 * Transcribes with Groq Whisper: turbo, then large-v3 on a provider error or timeout. Asks for verbose_json so the
 * provider's own `duration` (seconds) is known: over 61 s throws BAD_REQUEST AI_TOO_LARGE, which withUse does not refund
 * (Whisper already billed those seconds). A 4xx other than 401/403/404/408/429 means the audio itself was refused: no
 * fallback, BAD_REQUEST AI_BAD_AUDIO (refunded). All models failing otherwise throws Error("AI_BUSY") (refunded).
 * Never logs the audio or the transcript: only model, status and error kind.
 */
export async function transcribeAudio(groq: Pick<Groq, "audio">, audio: CheckedAudio, lang: VoiceLang, opts: TranscribeOpts = {}): Promise<{ text: string }> {
    const deadline = Date.now() + (opts.deadlineMs ?? 45000);
    const failures: string[] = [];
    let refused = false;
    for (const model of WHISPER_MODELS) {
        const left = deadline - Date.now();
        if (left <= 0) { failures.push("deadline"); break; }
        let r: any;
        try {
            const file = await toFile(audio.bytes, `voice.${audio.format}`, { type: audio.mime });
            r = await groq.audio.transcriptions.create(
                {
                    model,
                    file,
                    response_format: "verbose_json",
                    temperature: 0,
                    ...(lang !== "auto" && { language: lang, prompt: PROMPTS[lang] }),
                },
                { timeout: Math.min(opts.timeoutMs ?? 30000, left), maxRetries: 0 },
            );
        } catch (e: any) {
            const status = Number(e?.status) || 0;
            failures.push(`${model}: ${status ? `HTTP ${status}` : e?.name === "APIConnectionTimeoutError" ? "timeout" : "network"}`);
            if (status >= 400 && status < 500 && !NOT_THE_AUDIO.has(status)) { refused = true; break; } // the audio was refused
            continue;
        }
        const seconds = Number(r?.duration);
        if (Number.isFinite(seconds) && seconds * 1000 > VOICE_CAPS.maxMs) {
            console.warn(`[ai] transcription refused: ${model} reported ${Math.round(seconds)} s`);
            throw bad("AI_TOO_LARGE");
        }
        const text = String(r?.text ?? "").replace(/\s+/g, " ").trim().slice(0, VOICE_CAPS.transcriptChars);
        return { text };
    }
    console.warn("[ai] transcription failed:", failures.join("; "));
    if (refused) throw bad("AI_BAD_AUDIO");
    throw new Error("AI_BUSY");
}

/** "auto" resolves by script: any Bangla letter in the transcript means Bangla. */
export const resolveLang = (lang: VoiceLang, text: string): "en" | "bn" => (lang === "auto" ? (/[ঀ-৿]/.test(text) ? "bn" : "en") : lang);
