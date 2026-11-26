# Kvitka Access Service

A private Node.js HTTP API for Firebase Authentication and Cloud Firestore. It can create an email/password account and its inert profile, find an existing account, grant access, revoke access, and let buyers activate a purchased programme themselves on the `/activate` page — no payment webhook needed.

## Setup

Use Node.js 22 or later. Run `npm ci`, set the server variables below and run `npm start`.

| Variable                         | Purpose                                                                                                                                                                                                                 |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `FIREBASE_PROJECT_ID`            | Firebase project ID. Use a test project first.                                                                                                                                                                          |
| `GOOGLE_APPLICATION_CREDENTIALS` | Path to a service-account credential if the runtime has no attached service identity. Prefer an attached identity where available. The identity needs to manage Firebase Auth users and read/write Firestore documents. |
| `SERVICE_TOKEN`                  | Server-to-server secret. Generate one with `openssl rand -hex 32` and put it in the host's secret manager.                                                                                                              |
| `HOST` and `PORT`                | Default to `127.0.0.1` and `8080`. Put a TLS-terminating proxy in front of the service for remote calls.                                                                                                                |

The Firebase web snippet identifies the project. The server uses [Application Default Credentials](https://firebase.google.com/docs/admin/setup). Keep server credentials and the bearer token out of browser code. Payments have no webhook: the checkout sends the buyer an activation link, and the `/activate` page turns a valid link into access right after the buyer signs in.

## Five checkout sections

| Offer ID            | Section                 | Firebase grant                    |
| ------------------- | ----------------------- | --------------------------------- |
| `women`             | Women’s Health          | `daily`                           |
| `swelling`          | Swelling & Body Balance | `rituals`                         |
| `face-body-posture` | Face · Body · Posture   | `practice`                        |
| `neuro`             | Neuro                   | `bellsPalsy`                      |
| `full`              | All programmes          | Full Access across the entire app |

Points (`points`) is free for everyone and has no checkout offer. To make it free in the app, the app team must ensure that Points content is marked free (for content gated by the documented paywall, `isPaid: false`). The access service does not write content or issue a per-user grant for free access.

## API

Every service-to-server call is a JSON POST with `Content-Type: application/json` and `Authorization: Bearer <SERVICE_TOKEN>`. Registration and grants also require an `Idempotency-Key` of 16–200 letters, numbers or characters from `_.:-`.

| Path                 | JSON body                                    | Response                          |
| -------------------- | -------------------------------------------- | --------------------------------- |
| `/v1/users/register` | `{email, password, displayName?, language?}` | `{uid}`                           |
| `/v1/users/lookup`   | `{email}`                                    | `{uid}`                           |
| `/v1/offers/grant`   | `{uid, offer, expiresAt}`                    | `{purchaseId, grantId, replayed}` |
| `/v1/access/grant`   | `{uid, scope, expiresAt, productId}`         | `{purchaseId, grantId, replayed}` |
| `/v1/access/revoke`  | `{uid, scope, grantId?}`                     | `{uid}`                           |
| `/v1/offers/claim`   | `{offer, duration}`                          | `{purchaseId, grantId, replayed, offer, label, scope, expiresAt}` |

`/v1/offers/claim` is the buyer route: it authenticates with the buyer's Firebase ID token instead of the service token, requires no `Idempotency-Key` (the server derives the key from the account and the link), and is called by the `/activate` page. It is the only endpoint a browser ever calls.

Send expiry using the UTC format returned by JavaScript’s `Date.toISOString()`. Full Access returns `grantId: null`. A direct grant accepts the five exact app scopes listed in the spec and `full`. Revoke Full Access with `scope: "full"`. Revoke a programme with its scope and the original grant ID. Revoking that grant again is a no-op. Another active grant for the same scope can keep that tab open.

Use a unique key per account creation and reuse the original payload and key on retries. If Firebase Auth succeeds before Firestore fails, the same registration can finish the profile without overwriting an existing document or changing the password. Use lookup to find an existing customer.

Use a stable order-line or billing-event identifier for each grant and reuse the resolved UID, expiry and product on retries. A successful replay returns the original IDs without writing again, even after expiry or revocation. Grants update the user and create the audit row in one Firestore transaction. Full Access sets the exact requested expiry. Integrations with recurring billing must order distinct renewal events so an older date cannot replace a later expiry.

## Verification

Run `npm test` for local contract tests. For a live integration check, use a test Firebase project or the Auth and Firestore emulators. Set both `FIREBASE_AUTH_EMULATOR_HOST` and `FIRESTORE_EMULATOR_HOST` before running against emulators. Test registration, a Neuro grant, Full Access and revocation, then verify the signed-in mobile app reads the test profile as expected. For the buyer page, open a valid link such as `/activate?offer=neuro&duration=3m`, which shows the sign-in form, and a mismatched one such as `/activate?offer=full&duration=3m`, which shows an invalid-link message instead. Signing in on a valid link activates the offer and shows the programme with its exact expiry date; signing in again on the same link shows the same date without writing a second grant.

## Buyer sign-in and registration

Serve `/activate` from the same HTTPS origin as this Node service. The page uses the
Kvitka Firebase web configuration for email/password authentication and password reset.
For production, set `FIREBASE_PROJECT_ID=kvitka-app` and add the host to Firebase
Authentication's authorised domains for the auth flows that require it. For a separate
test project, replace the public Firebase configuration in `public/activate.js` first.

| Programme               | Page path                                                          |
| ----------------------- | ------------------------------------------------------------------ |
| Women’s Health          | `/activate?offer=women&duration=3m` (or `duration=6m`)             |
| Swelling & Body Balance | `/activate?offer=swelling&duration=3m` (or `duration=6m`)          |
| Face · Body · Posture   | `/activate?offer=face-body-posture&duration=3m` (or `duration=6m`) |
| Neuro                   | `/activate?offer=neuro&duration=3m` (or `duration=6m`)             |
| Full Access             | `/activate?offer=full&duration=14d` (or `duration=6m`)             |

Both query parameters are required and validated by the page. `offer` must be one of the
five exact lowercase offer IDs. `duration` must be `3m`, `6m` or `14d` and must be allowed
for that offer — 3 or 6 months for the four programmes, 14 days or 6 months for Full Access.
Any missing, unknown or mismatched combination shows an invalid-link message instead of the
sign-in form.

After sign-in, the page sends the Firebase ID token and the link parameters to
`POST /v1/offers/claim`. The server verifies the token, creates a canonical, inert
profile when one is missing, and grants the purchased access itself — the expiry is
computed on the server from the duration at the activation moment (14 days, or 3 or
6 calendar months). The page then shows a success screen with the programme and the
exact expiry date, and the signed-in mobile app unlocks the tab within seconds through
its live profile snapshot. Existing profiles are preserved, and activating the same
link again on the same account replays the original expiry without writing again.

Every failure on the page shows its own actionable message — a weak password, an
existing account, wrong credentials, too many attempts, an invalid link or an
activation failure — and a support contact sits under the form: a `mailto:` link to
`hello@liliyavorski.com` with the subject pre-filled with the programme from the link.

The activation link is an open format: anyone who learns the `?offer=…&duration=…`
pattern can activate one grant per account for any listed offer and duration. Treat
every link as an entitlement — send it only to the paying buyer, keep it out of public
marketing, and use the private `/v1/offers/grant` API for terms the link cannot express,
such as stacking or extending access for a repeat purchase. Never put the service
bearer token in the buyer URL or browser code.
