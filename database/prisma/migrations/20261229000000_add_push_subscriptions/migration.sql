-- CreateEnum
CREATE TYPE "PushChannel" AS ENUM ('WEB_PUSH', 'EXPO_PUSH');

-- CreateTable
CREATE TABLE "push_subscriptions" (
    "id" UUID NOT NULL,
    "room_id" UUID NOT NULL,
    "participant_id" UUID NOT NULL,
    "channel" "PushChannel" NOT NULL,
    "endpoint" TEXT,
    "p256dh" VARCHAR(255),
    "auth_secret" VARCHAR(255),
    "expo_push_token" VARCHAR(255),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "push_subscriptions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "push_subscriptions_room_id_participant_id_idx" ON "push_subscriptions"("room_id", "participant_id");

-- CreateIndex
CREATE INDEX "push_subscriptions_participant_id_idx" ON "push_subscriptions"("participant_id");

-- Deduplicate repeated registrations for the same participant + target
CREATE UNIQUE INDEX "uq_push_sub_participant_endpoint"
  ON "push_subscriptions" ("participant_id", "endpoint")
  WHERE "endpoint" IS NOT NULL;

CREATE UNIQUE INDEX "uq_push_sub_participant_expo_token"
  ON "push_subscriptions" ("participant_id", "expo_push_token")
  WHERE "expo_push_token" IS NOT NULL;

-- Channel payload completeness invariant
ALTER TABLE "push_subscriptions"
  ADD CONSTRAINT "chk_push_subscriptions_channel_fields"
  CHECK (
    ("channel" = 'WEB_PUSH' AND "endpoint" IS NOT NULL AND "p256dh" IS NOT NULL AND "auth_secret" IS NOT NULL AND "expo_push_token" IS NULL)
    OR
    ("channel" = 'EXPO_PUSH' AND "expo_push_token" IS NOT NULL AND "endpoint" IS NULL AND "p256dh" IS NULL AND "auth_secret" IS NULL)
  );

-- AddForeignKey
ALTER TABLE "push_subscriptions" ADD CONSTRAINT "push_subscriptions_room_id_fkey"
  FOREIGN KEY ("room_id") REFERENCES "trip_rooms"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "push_subscriptions" ADD CONSTRAINT "push_subscriptions_participant_id_fkey"
  FOREIGN KEY ("participant_id") REFERENCES "trip_participants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Deny-by-default Row Level Security (ADR-019, zero permissive policies)
ALTER TABLE "push_subscriptions" ENABLE ROW LEVEL SECURITY;
