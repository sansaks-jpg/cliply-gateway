import { serve } from "@hono/node-server";
import app from "./index";

const port = 8081;
console.log(`Cliply API Gateway (VPS Node.js) running on port ${port}`);
serve({
  fetch: app.fetch,
  port
});
