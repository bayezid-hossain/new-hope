const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
// Asia/Dhaka is UTC+6 with no DST; format in that zone so the date matches what officers picked.
const fmt = (d: Date) => {
    const x = new Date(d.getTime() + 6 * 3600 * 1000);
    return `${String(x.getUTCDate()).padStart(2, "0")} ${MONTHS[x.getUTCMonth()]} ${x.getUTCFullYear()}`;
};

/** One row per linked sale. Returns null when nothing blocks. */
export function blockedSalesMessage(links: { entryId: string; entryDate: Date }[]): string | null {
    if (links.length === 0) return null;
    const byEntry = new Map<string, Date>();
    for (const l of links) byEntry.set(l.entryId, l.entryDate);
    const dates = [...byEntry.values()].sort((a, b) => a.getTime() - b.getTime()).map(fmt);
    if (links.length === 1) return `This sale is in Money info (entry of ${dates[0]}). Edit or revert that entry first.`;
    const which = dates.length === 1 ? `entry of ${dates[0]}` : `entries of ${dates.join(", ")}`;
    const those = dates.length === 1 ? "that entry" : "those entries";
    return `${links.length} sales of this cycle are in Money info (${which}). Edit or revert ${those} first.`;
}
