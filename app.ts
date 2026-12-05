import express, { type Express } from "express";
import cors from "cors";
import pinoHttp from "pino-http";
import router from "./routes";
import { logger } from "./lib/logger";

const app: Express = express();
app.set("trust proxy", 1);

app.use(
  pinoHttp({
    logger,
    serializers: {
      req(req) {
        return {
          id: req.id,
          method: req.method,
          url: req.url?.split("?")[0],
        };
      },
      res(res) {
        return {
          statusCode: res.statusCode,
        };
      },
    },
  }),
);
app.use(cors());
// Pas de lecture JSON/formulaire ici : l'application ne reçoit que des fichiers audio (multer).
// Cela évite d'exposer la faille de « body-parser » tant que les dépendances ne sont pas mises à jour.

app.use("/api", router);

app.use((err: unknown, _req: express.Request, res: express.Response, next: express.NextFunction) => {
  if (
    typeof err === "object" &&
    err !== null &&
    "type" in err &&
    err.type === "entity.too.large"
  ) {
    res.status(413).json({ error: "Le fichier audio dépasse la taille maximale autorisée." });
    return;
  }
  next(err);
});

// Dernier filet : toute autre erreur renvoie un message lisible (et non une page HTML) et est notée dans les journaux.
app.use((err: unknown, req: express.Request, res: express.Response, _next: express.NextFunction) => {
  req.log.error({ err }, "Unhandled error");
  if (res.headersSent) return;
  const status =
    typeof err === "object" && err !== null && "status" in err && typeof err.status === "number" && err.status >= 400 && err.status < 600
      ? err.status
      : 500;
  res.status(status).json({ error: `Erreur du serveur (code ${status}). Réessayez avec un fichier plus court, ou plus tard.` });
});

export default app;
