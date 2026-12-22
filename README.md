# QuizHub

A live quiz platform on AWS. A host starts a game, players join on their phones with a PIN or a QR code, and
everybody answers at the same time. Hosts build their own quizzes or copy moderated templates from a marketplace.

It is a university project about cloud architecture, so the interesting part is how it runs: spread over three
Availability Zones, scaled up before a game starts, defined and tested as code, and removed again after each session.

## Architecture

```
phones / hosts / admins
        |
   CloudFront                       the only public entry point, HTTPS
        |  VPC origin
   Application Load Balancer        internal, HTTPS, 3 zones
        |
   web (SvelteKit)  -->  game, library, hosts       Rust services on ECS Fargate (arm64)
                           |        |
                       DynamoDB   Aurora PostgreSQL Serverless v2
                           |
                      EventBridge  -->  Step Functions, Lambda, SQS
```

| Part | What it does |
|---|---|
| `web` | Pages and the backend for the browser. Players are guests, hosts and admins sign in through Cognito (OIDC, passkeys) |
| `game` | Live games in DynamoDB. A conditional transaction keeps the player limit under any number of simultaneous joins |
| `library` | Quizzes, templates and their publication, in PostgreSQL |
| `hosts` | Host profiles, plans and quotas, in PostgreSQL |
| Step Functions | `GameLoop` raises capacity and runs the questions of a game. `PublishTemplate` checks a template, waits for an admin, publishes it, and undoes the publication when a step fails |
| Lambda | Scoring, statistics, image checks and resizing, the activity log, validation of restored backups |
| AppConfig | Feature flags, plan limits and timeouts at runtime. A gradual rollout is rolled back when an alarm fires |
| AWS Backup | Daily backups in a locked vault, and a weekly restore test |

Network, databases, user accounts and backups are permanent and cost almost nothing while idle. Everything else is a
stack that is created for a session and destroyed afterwards. A nightly job removes what was forgotten.

## Repository

| Directory | Contents |
|---|---|
| [`services/`](services/README.md) | Rust workspace: services, Lambda functions, database migrations and seed content |
| `web/` | SvelteKit app, with unit and browser tests |
| `infra/` | AWS CDK app in TypeScript |
| `load/` | k6 scenarios, for example a full game and a storm of joins |
| `.github/` | Workflows, and scripts for operating an environment |

## Run it locally

Needs Docker, a current stable Rust toolchain and Node.js 24. No AWS account.

```sh
cd web && npm ci && npm run local          # http://localhost:3000, sign in as host or admin
```

## Tests

```sh
cd services && docker compose up -d --wait && cargo test --workspace
cd web      && npm run check && npm test
cd infra    && npm ci && npm test          # unit and snapshot tests, and simulated runs of the state machines
```

The browser tests in `web/e2e` run against `npm run local -- --built` with `npm run test:e2e`. The `integ` workflow
deploys a small stack to AWS, checks it and removes it again.

## Deployment

GitHub Actions signs in to AWS with short-lived OIDC tokens; no keys are stored. Each GitHub environment has its own
role.

| Workflow | Purpose |
|---|---|
| `ci` | Tests, without access to AWS |
| `images` | Builds the container images and Lambda binaries |
| `permanent` | Shows the diff of a permanent stack and deploys it after approval |
| `up`, `down` | Creates and destroys an environment: `dev` (small, on Spot capacity) or `demo` (every service in three zones) |
| `nightly-down` | Destroys forgotten environments, unless `KEEP_UP_UNTIL` holds it for a few hours |
| `integ` | Integration test on AWS |

Account, domain and certificates are set in [`infra/lib/config.ts`](infra/lib/config.ts).
