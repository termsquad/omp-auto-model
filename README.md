# Auto Model for Oh My Pi

**Choose the models you trust. Let Auto pick one for each step.**

A quick edit and a failing test can need different models. Auto can switch between them in the same conversation, including after a tool runs. Choose a specific model in `/model` and OMP takes over immediately.

`omp-auto` opens the native OMP interface with your existing sign-ins, tools and sessions. It runs alongside `omp`, not in its place.

## Get started

**Beta** · Requires Bun 1.5.0 · Includes OMP 19.8.15

```sh
npm install -g --ignore-scripts omp-auto-model@0.1.0-beta.1
omp-auto
```

Installing from a local build? Replace `omp-auto-model@0.1.0-beta.1` with `./omp-auto-model-0.1.0-beta.1.tgz`.

1. Open `/auto models` and choose a provider. Nothing is enabled by default.
2. Select **Configure billing and destination**. Confirm the endpoint and coverage for every eligible account.
3. Open **Search models**, choose a model, then **Enable model**. Repeat for any others. Choose **Back** → **Save changes**.
4. Run `/auto on`. After your first request, run `/auto explain` to see which model answered and why.

To stop routing, run `/auto off` or select another model in `/model`. To resume a conversation with Auto available, use `omp-auto --resume <session>`.

## Everyday controls

| Command | What it does |
| --- | --- |
| `/auto status` | Show the active model, limits and judge. |
| `/auto explain` | Explain the last choice or why Auto stopped. |
| `/auto profile fast` | Favor speed. Use `/auto profile auto` to reset. |
| `/auto effort high` | Pin reasoning effort on this branch. Use `/auto effort auto` to unpin. |
| `/auto usage` | Show cached quota. Add `refresh` to request updated reports. |
| `/auto config` | Adjust context, output, quota reserves and judge limits. |

If another extension owns `/auto`, use `/omp-auto` instead.

## How Auto chooses

Auto considers only models allowed by **both** OMP and your saved selection. It checks tools, images, context, quota and task difficulty before comparing speed, reliability and cost. If none qualify, Auto stops. It won’t replay a response that has already started.

<details>
<summary><strong>Optional: use Jev to assess the task</strong></summary>

Classification starts locally. To add Jev, sign in to OMP Pass, confirm a capped Stencil plan, select Jev as OMP’s `@judge`, then run `/auto judge`. Chat approval alone does not enable Jev. Use `/auto judge off` to return to local classification.

Auto sends Jev structured labels, not conversation history or tool results. Optional keywords come from a fixed English and Spanish vocabulary. These calls count against the provider budget.

With OMP’s **Thinking Level** set to **auto**, OMP handles the initial classification under its own settings. Auto reuses a confident result from the approved Jev model instead of asking again. If it can’t verify the result, it uses local classification.

Auto evaluates difficulty, reasoning and task type separately. Below 65% confidence, it decides that part locally. For example, `code 2 → code 3 · Local: reasoning` means Jev raised the minimum capability while Auto chose the reasoning level locally. A partial judgment cannot dismiss a local risk.

</details>

<details>
<summary><strong>Subscriptions, limits and paid requests</strong></summary>

Only choose **Subscription with confirmed hard cap** if your plan prevents extra charges. Use OMP sign-in, not an API key, for Codex, Claude, Stencil Pass and fixed Fireworks Nexus Standard models. Confirm each Claude model individually. A listed price is not proof of coverage. Nexus Auto and premium lanes are excluded.

With multiple sign-ins, Auto prefers an authorized account with more quota headroom. If that sign-in fails before sending, Auto can use another eligible account with confirmed quota for the same model. It won’t override an explicit OMP account pin.

**Require verifiable remaining quota** checks every applicable window, even with a 0% reserve. A healthy daily balance can’t override an unknown, stale or exhausted weekly limit. A dollar budget does not measure subscription credits.

Pay per use is off by default. It requires a UTC monthly budget and individual rate approval for a supported OpenAI Responses snapshot (`gpt-4o-2024-05-13`, `2024-08-06` or `2024-11-20`), not Codex. Only standard text and local function tools qualify. Confirm rates only if they are guaranteed ceilings. Auto reserves the full input window and output allowance before sending. Missing usage keeps that reservation until the period ends. This local limit cannot cap spending in other clients.

</details>

<details>
<summary><strong>OMP integration and troubleshooting</strong></summary>

- **No eligible model?** Run `/auto models search <name>` to check selection and OMP scope. Check sign-in, billing and quota before changing limits.
- **Prewalk** pauses only while Auto is selected. OMP’s saved preferences stay intact. A pending handoff is discarded. Use a specific model for `--plan-yolo`.
- **Spotlight and subagents** stay under OMP’s control. Auto routes only the main conversation. Herdr uses OMP’s native session identity.
- **Preview decisions** with `/auto shadow on` while using a specific model. Turn it off with `/auto shadow off`.
- **Settings** live in `omp-auto-model/config.json` under the OMP agent directory, not in your project. After manual edits, run `/auto config reload` while idle.
- **Uninstall** with `npm uninstall -g omp-auto-model`. Your original `omp` command stays in place.

</details>

<details>
<summary><strong>Verify locally or build the package</strong></summary>

On Linux, with Bun 1.5.0, Git, npm and a C compiler:

```sh
bun install --frozen-lockfile
bun run test
npm pack --ignore-scripts
```

The contract suite uses isolated profiles, blocks external network access and includes a synthetic routing replay. It does not prove live provider compatibility. The [compatibility workflow](https://github.com/termsquad/omp-auto-model/blob/HEAD/.github/workflows/compatibility.yml) tests the pinned OMP release and checks 19.x candidates separately.

</details>
