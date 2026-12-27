import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { compress } from "hono/compress";
import { contextStorage } from "hono/context-storage";
import { cors } from "hono/cors";
import { requestId } from "hono/request-id";
import { secureHeaders } from "hono/secure-headers";
import { handleError, problem } from "./common/problem.js";
import { env } from "./config/env.js";
import { auth } from "./middleware/auth.js";
import { requestLogger } from "./middleware/logger.js";
import {
  accountDeleteLimit,
  accountExportLimit,
  adminRetryLimit,
  episodeViewLimit,
  profileExportLimit,
  questionPackLimit,
  reportCreateLimit,
  reportRetryLimit,
  reportTranslationLimit,
  reportUploadedLimit,
  shareCreateLimit,
  shareViewLimit,
  yearReviewIntroLimit,
} from "./middleware/rate-limit.js";
import { adminRoutes } from "./modules/admin/index.js";
import { profileQuestionsRoutes, questionsRoutes } from "./modules/assistant/index.js";
import { dashboardRoutes } from "./modules/dashboard/index.js";
import {
  episodesRoutes,
  profileEpisodesRoutes,
  reportEpisodeRoutes,
} from "./modules/episodes/index.js";
import { healthRoutes } from "./modules/health/index.js";
import { linksRoutes } from "./modules/links/index.js";
import { meRoutes } from "./modules/me/index.js";
import { paymentsRoutes, paymentsWebhookRoutes } from "./modules/payments/index.js";
import { profilesRoutes } from "./modules/profiles/index.js";
import { reportsRoutes } from "./modules/reports/index.js";
import { sharedExportRoutes, sharesRoutes } from "./modules/shares/index.js";
import { spendRoutes } from "./modules/spend/index.js";
import { suggestionsRoutes } from "./modules/suggestions/index.js";
import { compareRoutes, trendsRoutes } from "./modules/trends/index.js";
import { yearReviewRoutes } from "./modules/year-review/index.js";

/** Mount public health, payment webhook and share routes before auth protects all subsequent routes. */
export const app = new Hono()
  .use(contextStorage())
  .use(requestId())
  .use(requestLogger)
  .use(
    secureHeaders({
      contentSecurityPolicy: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] },
      strictTransportSecurity: "max-age=31536000; includeSubDomains",
    }),
  )
  .use(cors({ origin: env.CORS_ORIGINS, maxAge: 7200 }))
  .use(compress())
  .use(
    bodyLimit({
      maxSize: 100 * 1024,
      onError: (c) => problem(c, 413, "Content Too Large", "The request is larger than 100 KB."),
    }),
  )
  .route("/health", healthRoutes)
  .route("/payments", paymentsWebhookRoutes)
  .use("/share/:token", shareViewLimit)
  .route("/share", sharedExportRoutes)
  .use(auth)
  .use("/reports", reportCreateLimit)
  .use("/me", accountDeleteLimit)
  .use("/me/export", accountExportLimit)
  .use("/me/question-packs", (c, next) =>
    env.ASSISTANT_ENABLED ? questionPackLimit(c, next) : next(),
  )
  .use("/profiles/:id/export.csv", profileExportLimit)
  .use("/profiles/:id/year-review/intro", yearReviewIntroLimit)
  .use("/episodes/:id", episodeViewLimit)
  .use("/reports/:id/uploaded", reportUploadedLimit)
  .use("/reports/:id/retry", reportRetryLimit)
  .use("/reports/:id/translation", reportTranslationLimit)
  .use("/reports/:id/share", shareCreateLimit)
  .use("/admin/reports/:id/retry", (c, next) =>
    c.var.userId === env.ADMIN_USER_ID ? adminRetryLimit(c, next) : next(),
  )
  .route("/dashboard", dashboardRoutes)
  .route("/me", meRoutes)
  .route("/profiles", profilesRoutes)
  .route("/profiles", yearReviewRoutes)
  .route("/profiles", profileEpisodesRoutes)
  .route("/profiles", profileQuestionsRoutes)
  .route("/profiles", suggestionsRoutes)
  .route("/questions", questionsRoutes)
  .route("/episodes", episodesRoutes)
  .route("/reports", reportsRoutes)
  .route("/reports", sharesRoutes)
  .route("/reports", linksRoutes)
  .route("/reports", reportEpisodeRoutes)
  .route("/trends", trendsRoutes)
  .route("/compare", compareRoutes)
  .route("/payments", paymentsRoutes)
  .route("/admin", spendRoutes)
  .route("/admin", adminRoutes);

app.onError(handleError);
app.notFound((c) => problem(c, 404, "Not Found"));

export type AppType = typeof app;
