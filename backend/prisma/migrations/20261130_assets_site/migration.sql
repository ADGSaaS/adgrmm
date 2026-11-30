-- An asset can belong to a site of its customer, not only to the customer. Additive: the column is nullable, existing assets keep working
-- without a site, and a deleted site simply leaves its assets without one (the application refuses to delete a site that still holds assets).
ALTER TABLE "assets" ADD COLUMN "site_id" UUID;

ALTER TABLE "assets" ADD CONSTRAINT "assets_site_id_fkey" FOREIGN KEY ("site_id") REFERENCES "sites"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE INDEX "assets_site_id_idx" ON "assets"("site_id");

-- An asset that comes from a device with an agent sits where the device sits.
UPDATE "assets" a SET "site_id" = d."site_id" FROM "devices" d WHERE a."device_id" = d."id" AND d."site_id" IS NOT NULL AND a."site_id" IS NULL;
