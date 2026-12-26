import { createTRPCRouter } from "../../init";
import { managementAnalyticsRouter } from "./analytics";
import { managementCyclesRouter } from "./cycles";
import { managementDocOrdersRouter } from "./doc-orders";
import { managementFarmersRouter } from "./farmers";
import { managementFarmerVisitsRouter } from "./farmer-visits";
import { managementFeedOrdersRouter } from "./feed-orders";
import { managementMembersRouter } from "./members";
import { managementNewFarmVisitsRouter, managementWeeklyReportsRouter } from "./field-reports";
import { managementMoneyRouter } from "./money";
import { managementOfficersRouter } from "./officers";
import { managementPerformanceReportsRouter } from "./performance-reports";
import { managementPricePoliciesRouter } from "./price-policies";
import { managementReportsRouter } from "./reports";
import { managementSaleOrdersRouter } from "./sale-orders";
import { managementSalesRouter } from "./sales";
import { managementStockRouter } from "./stock";


export const managementRouter = createTRPCRouter({
    cycles: managementCyclesRouter,
    farmers: managementFarmersRouter,
    farmerVisits: managementFarmerVisitsRouter,
    analytics: managementAnalyticsRouter,
    members: managementMembersRouter,
    money: managementMoneyRouter,
    newFarmVisits: managementNewFarmVisitsRouter,
    weeklyReports: managementWeeklyReportsRouter,
    officers: managementOfficersRouter,
    performanceReports: managementPerformanceReportsRouter,
    pricePolicies: managementPricePoliciesRouter,
    reports: managementReportsRouter,
    feedOrders: managementFeedOrdersRouter,
    docOrders: managementDocOrdersRouter,
    saleOrders: managementSaleOrdersRouter,
    sales: managementSalesRouter,
    stock: managementStockRouter,
});
