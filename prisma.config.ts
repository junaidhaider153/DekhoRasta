// Prisma 7+ configuration. Connection URL lives here (NOT in database/prisma/schema.prisma).
import "dotenv/config";
import { defineConfig, env } from "prisma/config";

export default defineConfig({
  schema: "database/prisma/schema.prisma",
  migrations: { path: "database/prisma/migrations" },
  datasource: { url: env("DATABASE_URL") },
});
