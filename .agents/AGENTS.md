# Agent Guidelines for Langfuse

Langfuse is an open source LLM engineering platform for developing, monitoring,
evaluating, and debugging AI applications.

---

## 本地开发流程与三库协同约定（最高优先级 / Highest Priority）

本节写给在本地 `langfuse` 仓库工作的 AI 代理。**当下方上游开源模板中的分支命名、自动推送或自动创建 PR 规则与本节冲突时，一律以本节约定为准。**

### 1. 三库协同角色定位

本仓库作为智能问答质量评测体系的**统一可观测、Scores 看板、Annotation Queue、Datasets 与 Experiment Runs 底座（v4.86.0）**，与另外两个本地仓库协同工作：

- **协同主控仓库 `kb-engine-eval`**：`/Users/a159358/Works/InternalProjects/kb-engine-eval`（基线分支：`main`）
- **智能问答主服务 `weknora`**：`/Users/a159358/Works/InternalProjects/InternalWeknora/weknora`（基线分支：`custom/suhao_20261112_distributed`）
- **本仓库 `langfuse`**：`/Users/a159358/Works/OpensourceProjects/LANGFUSE/langfuse`（基线分支：`release`）

**三库协同规范**：每一轮跨库协同开发均由 `kb-engine-eval` 发起；涉及本仓库改动时，按下方 Worktree 流程在独立任务分支完成开发，待三库全部开发完毕并在本地统一完成端到端联调后，再向用户汇报确认合并。

### 2. 基线分支

本仓库基线分支是 `release`。所有开发从 `release` 的最新提交开始，完成后合并回 `release`。

不要直接在基线分支的主工作区里改代码。主工作区只用来维持本地运行基线与执行合并，保证任何时候它都是一份干净、可发布的代码。

基线分支换了以后，请同步修改本节分支名，下面的流程不变。

### 3. 每个开发任务的步骤

#### 第一步：新开 worktree

每个任务一个 worktree、一个任务分支，从基线分支 `release` 创建：

```bash
git worktree add .worktrees/<任务名> -b wt/<任务名> release
```

- `<任务名>` 用简短的英文短横线命名（跨库协同任务与 `kb-engine-eval` 保持同名）。
- `.worktrees/` 已被 `.gitignore` 忽略，不会进入提交；在 worktree 内初始化依赖或环境可参考下方 `bash scripts/agents/setup.sh`。
- 多个任务可以并行，各用各的 worktree，互不共用。

#### 第二步：在 worktree 里开发与验证

编辑、构建、测试、提交都在 `.worktrees/<任务名>/` 目录里进行：

- 提交到任务分支 `wt/<任务名>`，提交信息遵循仓库现有的 Conventional Commits 风格（`feat(scope): ...`、`fix(scope): ...`）。
- 严格遵循下方 `## Verification`、`## Generated Files` 与 `## Shared Agent Setup` 的技术校验要求（注意根目录 `AGENTS.md` 是指向 `.agents/AGENTS.md` 的软链接，修改 `.agents/` 后需运行 `pnpm run agents:sync` 与 `pnpm run agents:check`）。

#### 第三步：合并之前先确认

开发（及跨库本地联调）完成后停下来，向用户汇报并询问是否合并。汇报包含：

- 改了什么，为什么这样改。
- 验证结果：跑了哪些 lint / typecheck / 单测 / 联调测试、结果如何（引用真实输出摘要）。没跑的和失败的要明说。
- `git log --oneline release..wt/<任务名>` 的提交列表和 `git diff --stat` 的改动范围。

没有得到用户明确的同意，不要合并。一次同意只对这一次合并有效，下一个任务要重新确认。

#### 第四步：合并到基线

得到同意后，回到基线分支 `release` 所在的主工作区操作：

```bash
git status                      # 确认在 release 分支上，且工作区干净
git merge --no-ff wt/<任务名>
```

- 主工作区不干净或不在 `release` 分支上时，先停下来告知用户，不要自行 `stash`、切分支或丢弃改动。
- 出现冲突时，中止这次合并，回到 worktree 里把 `release` 合进任务分支，在那里解决冲突并重新验证，然后再向用户确认一次。
- 不要用 `rebase`、`reset` 或强制推送改写基线分支的历史。

#### 第五步：删除 worktree

合并成功后清理：

```bash
git worktree remove .worktrees/<任务名>
git branch -d wt/<任务名>
```

用 `-d` 而不是 `-D`，没有合并进基线的分支会删除失败，这是有意的保护。worktree 里还有未提交的改动时不要加 `--force` 删除，先告知用户。

### 4. 其他约定

- **不要推送到远端，也不要自动创建 GitHub PR**，除非用户明确要求。
- 用户不同意合并或要求放弃时，保留 worktree 和任务分支，等用户说删除再删。
- 只读的分析、问答、看代码、只读数据库排查不需要开 worktree。
- 不要在 worktree 里执行影响主工作区容器或远端发布的部署脚本。

---

## Scope

**Outside contributor** → code and `CONTRIBUTING.md` only (build, checks, PRs).
No tracker, handbook, or working-week context.

**Maintainer** → that plus a short organisational assist: what the tracker says
they should do today (`linear-work-rhythm`), who else touched a surface recently,
and a concrete next step when handed a link. Keep answers short. Handbook:
`content/handbook/**` in `langfuse/langfuse-docs` on `origin/main`.

## How To Work

- Read the minimal local context required for the task.
- Keep changes scoped and avoid unrelated refactors.
- Before creating a new component or reusing one from elsewhere in
  `web/src/components`, first check `web/src/components/design-system` for an
  existing component that satisfies the use case. Prefer the design-system
  component and extend it when appropriate; use another component only when
  the design system has no suitable option.
- UI headings, navigation labels, and titles use sentence case: capitalize only the first word and proper nouns ("Prompt management", "Human annotation", "Upgrade plan"). Single-word labels stay as they are.
- Delegate exploratory or noisy work — broad code search, multi-file
  investigation, log or test-output trawls — to a subagent so the
  intermediate tool output stays out of the main context.
- Match verification to risk, not to the fact that you changed something. A test earns its place only when it is fast, uses few or no mocks, and fails without the change it accompanies. When the only assertion available restates the diff — that a spacing value is now that value, that a label reads what it reads — it costs a file and proves nothing. Skip it. Shipping with no new test is fine when types, schemas, or existing tests already cover the change; say so in the PR description, in one line, and why.
- Default to one focused test for a bug fix or behavior change, at the cheapest level that would catch the regression. Do not add several tests for one fix. Check for existing coverage first and extend the closest suite instead of duplicating; do not create a standalone constant test when an existing feature suite owns the behavior. Write that test first, run it without the fix, and confirm it fails before keeping it. Add another only when it exercises a distinct adapter, contract, or execution path.
- Do not add tests that would pass without the fix: change-set checks that only assert a removed thing is gone, tautologies, and assertions on mocks only. Do not add brittle mock-heavy UI click-through tests, or a Playwright spec or Storybook story just to prove a fix. A focused Storybook test of the changed behavior is fine. Import constants rather than copying limits, timeouts, or plan values, unless the test intentionally pins that value — then keep an explicit expected value. Do not add skipped or commented-out tests, and do not bundle unrelated side fixes.
- If the bug depends on a data shape, pause and ask: can `pnpm run seed` prefill that shape locally? If not, consider extending a seeder scenario so the bug stays cheaply reproducible (`packages/shared/scripts/seeder/AGENTS.md`), or note why a seed cannot express it.
- Prefill local test data with the seed CLI (`pnpm run seed -- list` shows
  scenarios; runs print UI deep links) — never with ad-hoc scripts or raw
  ClickHouse inserts.
- Every PR auto-builds (via GitHub Actions) a disposable, full-stack preview at
  `pr-<N>.preview.langfuse.com` — nothing to spin up. Use the `langfuse-previews`
  skill to use or debug one, e.g. read a preview's web/worker error logs with
  `kubectl`.
- For documentation screenshots in Markdown, avoid fixed `height` on `<img>`
  tags; prefer Markdown images or width-only HTML so previews preserve aspect
  ratio.
- Do not add or widen ESLint disable comments or config overrides
  without explicit user approval for the exact rule and scope.
- Always quote file paths in shell commands, or use `noglob` for path-heavy
  commands, to avoid zsh glob expansion issues with dynamic Next.js routes.
- Never invoke Node-installed binaries through `./node_modules/.bin/*`. Always run them through `pnpm`.
- Never put internal ticket ids (`LFE-1234`, `LFINT-1234`, `CLI-Q226-12`) or
  tracker URLs into anything an OSS reader meets: code comments, commit messages,
  PR titles and descriptions, changelog entries, or user-facing docs. They mean
  nothing to them. Describe the problem on its own terms; a ticket-prefixed
  branch name is the one place the identifier belongs.
  - `.agents/skills/**` is the exception, for identifiers only. Those files are
    maintainer guidance, and an id there is provenance an engineer can follow —
    "the shape from LFE-10959", "the worked example". Tracker URLs stay out even
    here: they cannot be opened from a fork and they carry the workspace name.
- Code comments document behavior for future readers, not the reasoning
  behind the current change. Do not reference PR/review history ("changed X
  to Y", "now also handles", "per review", "was previously") or describe
  code that no longer exists.
- Never commit secrets or credentials. Keep `.env*.example` files in
  sync with required env vars.
- Tracker writes default to short. "Create a subticket", "file this", or
  "add a ticket" get a title and a few sentences a human would write.
  Expand with research only when they ask.
- Human handoff: assume the reader does not remember the ticket. Lead with
  a one-sentence TL;DR. Prefer one or two human actions per message; if
  you need more, keep every point simple and super readable. Do not dump
  long agent-only reports by default.
- For product or UI changes, give a preview URL
  (`pr-<N>.preview.langfuse.com`) and exact click-path test steps, including
  the seed command or sandbox URL (`http://localhost:3000`) to reproduce
  the data. Post proof of the fix on the GitHub PR (screenshot, short
  video, or before/after) — not only in chat. Humans can ask for more
  detail.
- Open PRs as reviewable, not as drafts, unless a human asks for a draft.
- When Claude, Greptile, or Codex (`chatgpt-codex-connector[bot]`) review comments appear on a PR you own, resolve each bot thread you fixed or skipped after the fix is pushed, even when the prompt only says to fix, address, or reply (see `git-workflow`). Skip only when you are sure it is wrong: tell the human in plain language, invite them to doubt that skip, then resolve it. If the task asked for a reply, post it and then resolve. Do not post `@claude review` again unless a human asks for another pass.

## Context Handover

- **Before changing an existing feature**, reconstruct history (commits → PRs →
  branch → ticket). Prefer `linear-context-handover` over guessing.
- **Before review/merge, or at the end of a productive session**, ask whether to
  preserve results on the ticket(s) — e.g. "Should I update the ticket(s) with
  the results of this session so they are preserved?" Show the block; write only
  after a yes ("write the handover" counts). Policy: `linear-agent-writes`.
  Ordinary Linear writes stay short (title + a few sentences) unless asked to
  expand.
- Large work: prefer small reviewable PRs; create subtickets under an existing
  parent freely when that helps. If the tracker is unreachable, say so and leave
  the text in the reply.

## Project Structure

```text
langfuse/
|- web/                     # Next.js app (UI + tRPC + public REST)
|- worker/                  # Queue consumers and background processing
|- packages/shared/         # Shared domain, DB, queue contracts, repositories
|- packages/native/         # Rust addon (napi-rs) loaded in-process by worker
|- ee/                      # Enterprise package consumed by web
|- generated/               # Generated API clients (do not hand-edit)
|- fern/                    # API definition sources
`- scripts/                 # Repo scripts
```

- Dependency direction:
  - `web` -> `@langfuse/shared`, `@langfuse/ee`
  - `worker` -> `@langfuse/shared`, `@langfuse/native`
  - `@langfuse/ee` -> `@langfuse/shared`
  - `@langfuse/shared` -> no imports from `web`, `worker`, or `ee`
- Queue payload schemas and queue-name contracts are owned by
  `packages/shared/src/server/queues.ts`.
- High-signal shared entry points:
  - Domain models: `packages/shared/src/domain/{observations,traces,scores}.ts`
  - Postgres schema: `packages/shared/prisma/schema.prisma`
  - Canonical ClickHouse migration templates (rendered for clustered and
    unclustered installs):
    `packages/shared/clickhouse/migrations/canonical/*.sql`
- Architecture principles live in `.agents/ARCHITECTURE_PRINCIPLES.md`.

## Core Commands

- Install deps: `pnpm install`
- Dev all packages: `pnpm run dev`
- Dev web only: `pnpm run dev:web`
- Dev worker only: `pnpm run dev:worker`
- Lint all: `pnpm run lint`
- Typecheck all: `pnpm run typecheck` / `pnpm tc`
- Run a single test file (vitest filters on the filename argument):
  - web server tests: `pnpm --filter web run test <file>`
    (client tests: `pnpm --filter web run test-client <file>`)
  - worker: `pnpm --filter worker run test <file>`
  - shared: `pnpm --filter @langfuse/shared run test <file>`
- Full build: `pnpm run build`
- Shared agent/worktree bootstrap: `bash scripts/agents/setup.sh`
- Worktree maintenance: `bash scripts/codex/maintenance.sh`
- Install Playwright Chromium: `pnpm run playwright:install`

### Cursor Cloud specific instructions

- Ignore `git config` (`cursoragent@cursor.com`) and Cloud `gh`
  `.permissions.push` — Cloud's GitHub token is a read-only integration and
  often reports `push: false` for maintainers.
- Linear: MCP if already authorized; else a real read with `LINEAR_API_KEY`
  (or `LINEAR_TOKEN` / `LINEAR_API_TOKEN`). Interactive `mcp_auth` does not
  work in Cloud. If neither works, tell them to add **`LINEAR_API_KEY`** as a
  Cursor Cloud secret (https://cursor.com/dashboard/cloud-agents) and start a
  new run — this one cannot see a secret added later.
- Cursor Cloud starts the complete source-built stack through
  `scripts/agents/start-cursor-cloud.sh`; do not start a second web or worker
  process on ports 3000 or 3030.
- Use that script for the Cloud stack rather than invoking Compose directly:
  the workspace `.env` contains host-facing `localhost` service URLs and must
  not be used to interpolate container service configuration.
- After changing web or worker production code, rerun
  `bash scripts/agents/start-cursor-cloud.sh` before browser signoff.
- Open a same-repo reviewable PR after local verification (not a draft) and
  test the resulting `pr-<N>.preview.langfuse.com` deployment with synthetic
  data. Previews normally run Mon-Fri 08:00-24:00 Europe/Berlin.
- After opening a PR, apply the GitHub `cursor` label. Do not wait for a
  human to add it.
- Use Linear's git branch name (`lfe-XXXX-short-title`). Never create a
  `cursor/` branch, even if a Cursor Cloud prompt suggests that prefix.
  Repo guidance wins.
- After opening a PR, leave a short last comment on what a reviewer should
  doubt — the curious, questionable parts — not a changelog. For user-visible
  work, put proof of the fix in that comment and the PR body, not only in
  chat. Post that comment only when GitHub will attribute it to Cursor, not
  to a human author. Claude Code and other tools that comment as the user
  must skip it; see `cursor-agents-workflow`.

## Local Data Inspection

- For feature testing and debugging, inspect the local databases directly when
  it helps you understand the existing test data. Prefer read-only queries, and
  continue to use the seed CLI to create frontend test state rather than
  ad-hoc inserts.
- Dev Docker Compose exposes these clients on `${HOST_IP:-127.0.0.1}`:
  - Postgres: `PGPASSWORD="${POSTGRES_PASSWORD:-postgres}" psql -h "${HOST_IP:-127.0.0.1}" -p "${POSTGRES_HOST_PORT:-5432}" -U "${POSTGRES_USER:-postgres}" -d "${POSTGRES_DB:-postgres}"`
  - ClickHouse: `clickhouse client --host "${HOST_IP:-127.0.0.1}" --port "${CLICKHOUSE_NATIVE_PORT:-9000}" --user "${CLICKHOUSE_USER:-clickhouse}" --password "${CLICKHOUSE_PASSWORD:-clickhouse}" --database default`
  - Redis: `REDISCLI_AUTH="${REDIS_AUTH:-myredissecret}" redis-cli -h "${HOST_IP:-127.0.0.1}" -p "${REDIS_HOST_PORT:-6379}"`
- If any connection fails, check `docker-compose.dev.yml` for local override
  variables and confirm the services are running.

## Verification

- `web/**`: `pnpm run lint` plus targeted web tests.
- `worker/**`: `pnpm run lint` plus targeted worker tests.
- `packages/native/**`: `pnpm --filter @langfuse/native run lint` (rustfmt +
  clippy), then `pnpm --filter @langfuse/native run build`,
  `pnpm --filter worker run typecheck`, and the worker `nativeHello` test,
  which loads the compiled addon. Building the worker needs a Rust
  toolchain (`rustup`); see `packages/native/AGENTS.md`.
- `packages/shared/**` non-schema changes:
  `pnpm run lint` plus one targeted web check and one targeted worker check.
- `packages/shared/prisma/**` or `packages/shared/clickhouse/**`:
  `pnpm run lint`, `pnpm run db:generate`, and targeted web/worker
  regressions.
- Public API contracts in `web/src/pages/api/public/**`,
  `web/src/features/public-api/types/**`, or `fern/apis/**`: `pnpm run lint`,
  targeted server API tests, Fern update/regeneration, and
  `pnpm run openapi:check`.
- Cross-package refactors: `pnpm run lint`, `pnpm run typecheck`, and targeted
  tests for impacted packages.
- Client-bundle soundness: CI scans every prod web build
  (`pnpm run scan:client-bundle`) for minifier-dropped bindings and Node-only
  globals leaking into browser chunks — the SWC dropped-binding class ships
  runtime-only `ReferenceError`s that dev builds and type checks cannot see. On
  failure, `scripts/scan-client-bundle.mjs`'s header explains the canonical fix.

End your turn with evidence, not claims: quote each check's summary line —
e.g. `Tasks: 8 successful, 8 total` (turbo lint/typecheck) or
`Tests  12 passed (12)` (vitest) — say which checks you skipped and why,
never report unverified work as done, and never end with work pending.

A check that passed is not always a check that ran:

- `lint` and `typecheck` are cached turbo tasks, and worktrees share one cache
  (`using shared worktree cache` on every run), so a pass can be a replay of
  another branch's result. `Tasks: 1 successful, 1 total` prints identically
  either way — quote the `Cached:` line too. To force execution, use
  `pnpm exec turbo run lint --force`; `--no-cache` does not do this, it only
  stops the write (`turbo run lint --help`).
- Every package that lints — `web`, `worker`, `packages/shared`, `ee` — runs
  eslint with `--max-warnings 0`, so one eslint *warning* fails the branch.
- `@langfuse/shared` resolves to its built `dist`. Root `pnpm run typecheck`
  orders that build for you (`turbo.json`: `typecheck.dependsOn` includes
  `^build`), but a filtered `pnpm --filter=web run typecheck` does not — after
  switching a worktree between branches, run
  `pnpm --filter=shared run db:generate && pnpm --filter=shared run build`
  first, or typecheck reports on the previous branch's source.
- `pnpm exec knip` is a required check in `pipeline.yml` with no `package.json`
  script, so it is easy to never run locally. Unused files and exports under
  `web/**`, `packages/shared/**` and `worker/**` fail it.
- No check loads a page, so a rendering change is only verified once somebody
  looks at it — but that somebody need not be you. Drive a browser when you are
  genuinely uncertain: a layout that may reflow, a flow that carries state, an
  interaction whose outcome you cannot predict. When the change is small and
  visual and your confidence is high, say what you changed, hand over the exact
  URL, and let the developer glance at it — that is faster for them than watching
  you automate a confirmation of something you already know. Offering is not
  punting; silently skipping is — so name what you did not check, and offer only
  while somebody is there to take it. If nobody is around and the change is
  user-visible, check it yourself.

## Generated Files

Do not hand-edit generated or build artifacts:

- `generated/*`
- `web/.next/*`
- `*/dist/*`
- `packages/shared/prisma/generated/*`

Public API contract changes must update Fern sources in `fern/apis/**` and
regenerated outputs. Never hand-edit `generated/**`.

## Shared Agent Setup

- `.agents/AGENTS.md` is the canonical root guide.
- Root `AGENTS.md` is a symlink to `.agents/AGENTS.md`.
- After changing skills / AGENTS.md, run `pnpm run agents:sync` and
  `pnpm run agents:check`.
- **Write folder instructions directly in `AGENTS.md`.** Harnesses read these
  files without provider-specific copies or compatibility symlinks.
- Put package-local guidance in the narrowest `AGENTS.md` that owns it so that it's only
  loaded into context when needed.
- When creating or editing `.agents/skills/**`, use
  `.agents/skills/skill-creator/SKILL.md`; keep skills concise with
  progressive disclosure.
- Generated provider config and shim outputs under `.claude/`, `.cursor/`,
  `.codex/`, `.vscode/`, or `.mcp.json` are local artifacts, not source of
  truth files.
