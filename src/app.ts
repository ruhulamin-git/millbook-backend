import express from "express";
import cors from "cors";
import helmet from "helmet";
import cookieParser from "cookie-parser";
import rateLimit from "express-rate-limit";
import { env } from "./config/env";
import { errorMiddleware } from "./lib/errors";
import { requireDeleteAuth } from "./middleware/auth";
import { authRouter } from "./modules/auth/auth.router";
import { organizationRouter } from "./modules/organization/organization.router";
import { rolesRouter } from "./modules/roles/roles.router";
import { productsRouter } from "./modules/products/products.router";
import { partiesRouter } from "./modules/parties/parties.router";
import { purchasesRouter } from "./modules/purchases/purchases.router";
import { productionRouter } from "./modules/production/production.router";
import { salesRouter } from "./modules/sales/sales.router";
import { inventoryRouter } from "./modules/inventory/inventory.router";
import { financeRouter } from "./modules/finance/finance.router";
import { investorsRouter } from "./modules/investors/investors.router";
import { closingRouter } from "./modules/closing/closing.router";
import { governanceRouter } from "./modules/governance/governance.router";
import { reportsRouter } from "./modules/reports/reports.router";
import { backupRouter } from "./modules/backup/backup.router";

export function createApp() {
  const app = express();
  app.set("trust proxy", 1);

  app.use(helmet({ crossOriginResourcePolicy: { policy: "cross-origin" } }));
  app.use(
    cors({
      origin: env.corsOriginsList,
      credentials: true,
      methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
      exposedHeaders: ["Content-Disposition", "X-Backup-Engine"],
    })
  );
  app.use(express.json({ limit: "2mb" }));
  app.use(cookieParser());

  if (env.NODE_ENV !== "test") {
    app.use(
      rateLimit({
        windowMs: 60 * 1000,
        limit: 300,
        standardHeaders: "draft-7",
        legacyHeaders: false,
      })
    );
  }

  app.get("/health", (_req, res) => {
    res.json({
      ok: true,
      service: "millbooks-backend",
      framework: "express",
      version: "2.0.0",
      timestamp: new Date().toISOString(),
    });
  });

  const CONFIDENTIAL_DELETE_PREFIXES = [
    "/accounts/",
    "/transfers/",
    "/reconciliations/",
    "/payments/",
    "/expenses/",
    "/salaries/",
    "/investors/",
    "/production/",
    "/sales/returns/",
    "/stocktakes/",
    "/closings/",
  ];

  const v1 = express.Router();
  v1.use((req, res, next) => {
    const normalizedPath = req.path.toLowerCase();
    if (req.method === "DELETE" && CONFIDENTIAL_DELETE_PREFIXES.some((prefix) => normalizedPath.startsWith(prefix))) {
      return requireDeleteAuth(req, res, next);
    }
    return next();
  });
  v1.use("/auth", authRouter);
  v1.use("/roles", rolesRouter);
  v1.use(organizationRouter);
  v1.use(productsRouter);
  v1.use(partiesRouter);
  v1.use("/purchases", purchasesRouter);
  v1.use("/production", productionRouter);
  v1.use("/sales", salesRouter);
  v1.use(inventoryRouter);
  v1.use(financeRouter);
  v1.use("/investors", investorsRouter);
  v1.use("/closings", closingRouter);
  v1.use(governanceRouter);
  v1.use(reportsRouter);
  v1.use("/backup", backupRouter);

  app.use("/api/v1", v1);
  app.use(errorMiddleware);

  return app;
}

