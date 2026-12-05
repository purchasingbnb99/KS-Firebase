# KARTU STOCK — RBAC Containment Patch V1.0.0

## Purpose
Interim security-containment patch based on repository HEAD `7687f3557406c9a511cd71379f2be78d67805eda`. This is not the final individual-admin RBAC implementation.

## Changes
- Remove the Reset Data Awal navigation link from both root and deployed `public/index.html`.
- Retire `/catalog-reset-center.html` and its browser JavaScript. The API path remains as a 410 Gone stub and performs no WIF/Firestore action.
- Move the retired Reset Center source and helpers under `security/retired-catalog-reset/`, outside Vercel's `public/` output and outside active `api/` routes.
- Hide Smart Photo Management and Legacy Archive menu items and block direct tab navigation.
- Return 403 from `/api/drive/photo-audit` and `/api/legacy-import-archive` for an authenticated Admin until per-account permissions are provisioned. Neither stub calls Google Drive, WIF, or Firestore.
- Remove the hardcoded browser-side Admin PIN fallback. Admin login now fails closed when `/api/drive/config` says server auth is not configured; otherwise it always uses `/api/session`.

## Preserved
- Products, mutations, requests, warehouses, archive collections, Google Drive files and photo references are not touched.
- Regular `/api/drive/photos` GET/POST/DELETE remains unchanged to avoid disrupting normal product-photo operations.
- `/api/monthly-asset-snapshots` and its Service Account/IAM are unchanged.
- Firestore Rules, Vercel environment variables, Firebase, IAM and production data are unchanged by this patch.

## Important source finding
The supplied `firestore.rules` file is not Firestore Rules source. It is a PowerShell clipboard-save script. Therefore this patch deliberately does not alter or deploy Firestore Rules. Do not deploy any rules replacement from this package. Obtain the actual complete Rules text from Firebase Console before the final RBAC migration.

## Current authentication limitation
The app initializes Firebase App and Firestore in the browser, but does not initialize Firebase Authentication. The server session is a shared `admin`/`staff` role model; Admin login still uses one server-held PIN. It does not identify individual Admin users. The final RBAC phase must add individual identity and a trusted server-side role/permission source before reopening Legacy Archive or Smart Photo Audit.

## Apply
Run `APPLY-KARTU-STOCK-RBAC-CONTAINMENT-V1.0.0.ps1` from the extracted package. The script validates repository HEAD and SHA-256 of all files it will change, creates a timestamped backup, then applies only the listed files/deletions. It does not execute Firebase, gcloud, Vercel, Firestore or Drive commands.

After extracting the ZIP, run the package static tests from the extracted package folder:
- `node --test .\tests\rbac-containment.test.mjs`

Then, from the repository root, run:
- `node --check api/catalog-reset-products.mjs`
- `node --check api/legacy-import-archive.mjs`
- `node --check api/drive/photo-audit.mjs`

Review `git diff` before commit/push. Deploy through the normal Vercel Production workflow only after local checks pass.
