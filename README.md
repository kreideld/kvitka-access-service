# Kvitka Access Service

A private Node.js HTTP API for Firebase Authentication and Cloud Firestore. It can create an email/password account and its inert profile, find an existing account, grant access and revoke access.

## Setup

Use Node.js 22 or later. Run `npm ci`, set the server variables below and run `npm start`.

| Variable | Purpose |
| --- | --- |
| `FIREBASE_PROJECT_ID` | Firebase project ID. Use a test project first. |
| `GOOGLE_APPLICATION_CREDENTIALS` | Path to a service-account credential if the runtime has no attached service identity. Prefer an attached identity where available. The identity needs to manage Firebase Auth users and read/write Firestore documents. |
| `SERVICE_TOKEN` | Server-to-server secret. Generate one with `openssl rand -hex 32` and put it in the host's secret manager. |
| `HOST` and `PORT` | Default to `127.0.0.1` and `8080`. Put a TLS-terminating proxy in front of the service for remote calls. |

The Firebase web snippet identifies the project. The server uses [Application Default Credentials](https://firebase.google.com/docs/admin/setup). Keep server credentials and the bearer token out of browser code. This API has no public signup form or payment webhook.

## Five checkout sections

| Offer ID | Section | Firebase grant |
| --- | --- | --- |
| `women` | Women’s Health | `daily` |
| `swelling` | Swelling & Body Balance | `rituals` |
| `face-body-posture` | Face · Body · Posture | `practice` |
| `neuro` | Neuro | `bellsPalsy` |
| `full` | All programmes | Full Access across the entire app |

Points (`points`) is free for everyone and has no checkout offer. To make it free in the app, the app team must ensure that Points content is marked free (for content gated by the documented paywall, `isPaid: false`). The access service does not write content or issue a per-user grant for free access.

## API

Every call is a JSON POST with `Content-Type: application/json` and `Authorization: Bearer <SERVICE_TOKEN>`. Registration and grants also require an `Idempotency-Key` of 16–200 letters, numbers or characters from `_.:-`.

| Path | JSON body | Response |
| --- | --- | --- |
| `/v1/users/register` | `{email, password, displayName?, language?}` | `{uid}` |
| `/v1/users/lookup` | `{email}` | `{uid}` |
| `/v1/offers/grant` | `{uid, offer, expiresAt}` | `{purchaseId, grantId, replayed}` |
| `/v1/access/grant` | `{uid, scope, expiresAt, productId}` | `{purchaseId, grantId, replayed}` |
| `/v1/access/revoke` | `{uid, scope, grantId?}` | `{uid}` |

Send expiry using the UTC format returned by JavaScript’s `Date.toISOString()`. Full Access returns `grantId: null`. A direct grant accepts the five exact app scopes listed in the spec and `full`. Revoke Full Access with `scope: "full"`. Revoke a programme with its scope and the original grant ID. Revoking that grant again is a no-op. Another active grant for the same scope can keep that tab open.

Use a unique key per account creation and reuse the original payload and key on retries. If Firebase Auth succeeds before Firestore fails, the same registration can finish the profile without overwriting an existing document or changing the password. Use lookup to find an existing customer.

Use a stable order-line or billing-event identifier for each grant and reuse the resolved UID, expiry and product on retries. A successful replay returns the original IDs without writing again, even after expiry or revocation. Grants update the user and create the audit row in one Firestore transaction. Full Access sets the exact requested expiry. Integrations with recurring billing must order distinct renewal events so an older date cannot replace a later expiry.

## Verification

Run `npm test` for local contract tests. For a live integration check, use a test Firebase project or the Auth and Firestore emulators. Set both `FIREBASE_AUTH_EMULATOR_HOST` and `FIRESTORE_EMULATOR_HOST` before running against emulators. Test registration, a Neuro grant, Full Access and revocation, then verify the signed-in mobile app reads the test profile as expected.

## Buyer sign-in and registration

Serve `/activate` from the same HTTPS origin as this Node service. The page uses the
Kvitka Firebase web configuration for email/password authentication and password reset.
For production, set `FIREBASE_PROJECT_ID=kvitka-app` and add the host to Firebase
Authentication's authorised domains for the auth flows that require it. For a separate
test project, replace the public Firebase configuration in `public/activate.js` first.

| Programme | Page path |
| --- | --- |
| Women’s Health | `/activate?offer=women` |
| Swelling & Body Balance | `/activate?offer=swelling` |
| Face · Body · Posture | `/activate?offer=face-body-posture` |
| Neuro | `/activate?offer=neuro` |
| Full Access | `/activate?offer=full` |

After sign-in, the browser sends the Firebase ID token to `POST /v1/account/profile`.
The server verifies it and creates a canonical, inert profile when one is missing.
Existing profiles are preserved. The offer parameter only labels the page. Paid access
requires a separate authorised grant from your server using the private grant API.
Never put the service bearer token in the buyer URL or browser code.
