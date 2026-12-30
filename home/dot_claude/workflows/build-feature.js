export const meta = {
  name: 'build-feature',
  description: 'Take an agreed plan to a CI-green PR: build, review, check the docs, open the PR, watch CI and answer the review bots',
  whenToUse: 'After a plan is agreed with the user. Load the build-feature skill first: it documents the args and the result.',
  phases: [
    {
      title: 'Implement',
      detail: 'the builder model builds the plan in a worktree, tests it, and verifies it when the repo has a verify skill',
    },
    {
      title: 'Review',
      detail:
        'skipped when review is "none"; otherwise the review model reviews the diff from the second-opinion code-review template, the builder model fixes, accepts or answers each finding, and the review model re-checks the fixes once',
    },
    {
      title: 'Doc check',
      detail:
        'skipped when no doc or skill file changed; otherwise a cold reader and an answer writer for each group of 20 docs, then an agent that fixes what the read found, deslops and commits',
    },
    {
      title: 'Open PR',
      detail: 'rebase, push, open the PR with its Checks lines, and publish the verify report when the repo has a verify skill',
    },
    {
      title: 'Watch CI',
      detail: 'watch the checks, and send the builder model to fix red CI, at most 2 times in the run',
    },
    {
      title: 'Bot review',
      detail:
        'once CI is green, collect the open review threads bots left on the PR, and send the builder model to fix the valid findings and answer each thread as the finding asks, at most 2 rounds; a push goes back through Watch CI, and no bot is asked to review again',
    },
  ],
};

const CLAUDE_MODELS = ['haiku', 'sonnet', 'opus', 'fable'];
// A Codex family means the newest listed Codex model of that family.
const CODEX_FAMILIES = ['sol', 'astra', 'luna', 'terra'];
const CODEX_MODEL_ID = /^gpt-\d+(\.\d+)*(-[a-z]+)+$/;
// When a reviewer fails, the review moves to the other family's default.
const FALLBACK_REVIEWER = { claude: 'sol', codex: 'opus' };
// The stages a resume can start its notes from, in the order the run reaches them.
const STAGES = ['implement', 'review', 'doc-check', 'open-pr', 'watch-ci', 'bot-review'];
const MAX_BOT_ROUNDS = 2;
const MAX_CI_FIXES = 2;
// A review takes 3 to 9 minutes; past 15, second-opinion moves to the next model.
const REVIEW_TIMEOUT_SECONDS = 900;
// A Codex build can run as long as a Claude one, so the cap only stops a hung run.
const CODEX_BUILD_TIMEOUT_SECONDS = 5400;
// The cold-read skill gives one reader 20 files at most.
const DOC_GROUP_SIZE = 20;
// The subject of each doc-check commit. The Cold read line names the parent of the first one.
const COLD_READ_SUBJECT = 'docs: fix what the cold read found and deslop the changed docs';

const MODEL_RULE = `a Claude model (${CLAUDE_MODELS.join(', ')}), a model family the codex CLI runs (${CODEX_FAMILIES.join(', ')}) or a codex CLI model ID such as gpt-6.2-sol`;
const ARGS_USAGE = `{ plan: string, branch: string, repo: string, base?: string, issue?: number, prNumber?: number, verifyCommands?: string[], builderModel?: model, review?: model | "none", resumeNotes?: string, resumeFrom?: ${STAGES.map((s) => `"${s}"`).join(' | ')} }, where a model is ${MODEL_RULE}`;

const parsedArgs = typeof args === 'string' ? JSON.parse(args) : args;

if (!parsedArgs || !parsedArgs.plan || !parsedArgs.branch) {
  throw new Error(`build-feature requires args: ${ARGS_USAGE}`);
}
// A workflow's agents start in the session's folder, which can be another repo,
// so every path the prompts name is built from the repo's absolute path. The
// prompts put it in shell commands unquoted, so it holds no space or shell character.
const REPO_PATH = /^(\/[\w.@+-]+)+\/*$/;
if (typeof parsedArgs.repo !== 'string' || !REPO_PATH.test(parsedArgs.repo)) {
  throw new Error(`build-feature: repo must be the absolute path of the repo's main checkout, with no spaces or shell characters, got ${JSON.stringify(parsedArgs.repo)}`);
}

const { plan, branch, issue, prNumber, verifyCommands, resumeNotes, resumeFrom } = parsedArgs;
const repo = parsedArgs.repo.replace(/\/+$/, '');
const base = parsedArgs.base || 'main';
const builderModel = parsedArgs.builderModel === undefined ? 'sonnet' : parsedArgs.builderModel;
const reviewer = parsedArgs.review === undefined ? 'sol' : parsedArgs.review;

/** The model family a model name belongs to, or null for a name that is no model. */
function familyOf(model) {
  if (CLAUDE_MODELS.includes(model)) return 'claude';
  if (typeof model === 'string' && (CODEX_FAMILIES.includes(model) || CODEX_MODEL_ID.test(model))) return 'codex';
  return null;
}

if (familyOf(builderModel) === null) {
  throw new Error(`build-feature: builderModel must be ${MODEL_RULE}, got ${JSON.stringify(builderModel)}`);
}
if (reviewer !== 'none' && familyOf(reviewer) === null) {
  throw new Error(`build-feature: review must be "none" or ${MODEL_RULE}, got ${JSON.stringify(reviewer)}`);
}
if (resumeNotes && !resumeFrom) throw new Error(`build-feature: resumeNotes needs resumeFrom, one of ${STAGES.join(', ')}`);
if (resumeFrom && !STAGES.includes(resumeFrom)) {
  throw new Error(`build-feature: resumeFrom must be one of ${STAGES.join(', ')}, got ${JSON.stringify(resumeFrom)}`);
}

const worktree = `${repo}/.worktrees/${branch}`;
// The implement stage writes the plan here once. Every later prompt names the
// file and never pastes the plan, so a resume replays each finished stage.
const runDir = `${worktree}/.build-feature`;
const planFile = `${runDir}/plan.md`;

/**
 * The resume notes join the prompts from the first agent of the `resumeFrom`
 * stage on, or of the first later stage when the run skips that one. Every
 * prompt before it stays byte-identical to the first run's, and the Workflow
 * tool replays those agents.
 */
let notesOn = false;
function enterStage(stage) {
  if (resumeFrom && STAGES.indexOf(stage) >= STAGES.indexOf(resumeFrom)) notesOn = true;
}
function notes() {
  return notesOn && resumeNotes ? `\n\nNotes from the caller for this resumed run, which come after the plan and override it where they differ:\n\n${resumeNotes}` : '';
}

/** What every later result carries, filled in as the run reaches each stage. */
const outcome = {
  reviewedBy: [],
  acceptedRisks: [],
  answeredFindings: [],
  docCheck: null,
  verifyPublish: null,
  rebaseConflicts: false,
  botUnanswered: [],
};

/**
 * Ends the run. `failed` is for an agent that returned nothing, which a resume
 * runs again; `blocked` is for an agent that finished and gave its reason.
 */
function stop(status, stage, reason, more = {}) {
  return { status, stage, branch, worktree, reason, ...outcome, ...more };
}

const HOOK_RULE = `Never bypass git hooks: no --no-verify, and no edit to a hook file. When a hook fails, fix the cause and commit again.`;

/**
 * Where the repo's vision lives. Every stage finds it by this one rule. It is
 * read from the base branch, so a change can't rewrite the vision it is held to.
 */
const VISION_SOURCE = `the \`## Vision\` section of AGENTS.md as it stands on origin/${base} (\`git -C ${worktree} show origin/${base}:AGENTS.md\`), from that heading to the next \`## \` heading. When origin/${base} has no AGENTS.md, or it has no such section, the repo has no vision`;

/** The ground rules for an agent that changes code. Repo setup comes from the repo's own AGENTS.md and CLAUDE.md. */
const REPO_RULES = `
Ground rules for working in this repo:
- Read AGENTS.md at the root of the worktree, and the agent docs it points to, before you change code, and load the skills it names for this kind of work. Its rules are binding.
- Read the repo's vision before you start: ${VISION_SOURCE}. Build within it.
- Set the worktree up as the repo's docs say: install its dependencies inside the worktree, and start the services its tests need.
- ${HOOK_RULE}
`;

/** How to tell a repo has a verify skill. Every stage uses this one rule. */
const HAS_VERIFY_SKILL = `AGENTS.md or CLAUDE.md names it, or \`.agents/skills/verify/\` or \`.claude/skills/verify/\` exists in the worktree`;
const RECHECK_RULE = `When the repo has a verify skill (${HAS_VERIFY_SKILL}) and a fix changes code, load the skill, and check again what the fix touches, as that skill says, before the fix's commit.`;

/** Keeps the agents that write docs before the doc check from running their own cold read or deslop. */
const DOC_CHECK_LATER = `A later stage of this run gives every changed doc and skill file one cold read and one deslop by fresh agents. So run no cold read and no deslop yourself, even where the repo's rules ask for one, and never return status=blocked for want of one.`;

const IMPLEMENT_SCHEMA = {
  type: 'object',
  required: ['status', 'summary', 'tests'],
  properties: {
    status: { enum: ['done', 'blocked'] },
    summary: { type: 'string', description: 'What was built, at PR-description altitude' },
    tests: { type: 'string', description: 'The last test command you ran, and the end of its output' },
    blockedReason: { type: 'string', description: 'Only when status=blocked: what stopped progress and what is needed' },
    verified: {
      type: 'string',
      description: 'Only when the repo has a verify skill: one or two sentences on what you verified, or why you could not',
    },
  },
};

const REVIEW_PREP_SCHEMA = {
  type: 'object',
  required: ['promptFile', 'reviewedHead', 'secondOpinionDir', 'principlesDir'],
  properties: {
    promptFile: { type: 'string', description: 'Absolute path of the review prompt you wrote' },
    reviewedHead: { type: 'string', description: 'Short hash of the worktree HEAD the prompt reviews' },
    secondOpinionDir: { type: 'string', description: 'Absolute folder of the second-opinion SKILL.md' },
    principlesDir: { type: 'string', description: 'Absolute folder of the engineering-principles SKILL.md' },
    blockedReason: { type: 'string', description: 'Only when a skill or file the prompt needs is missing' },
  },
};

const FINDING = {
  type: 'object',
  required: ['file', 'kind', 'trigger', 'effect'],
  properties: {
    file: { type: 'string' },
    line: { type: 'integer' },
    kind: { enum: ['defect', 'risk', 'unneeded'] },
    trigger: { type: 'string', description: 'The input or sequence of events that triggers it' },
    effect: { type: 'string', description: 'What happens then' },
    check: { type: 'string', description: 'The check that shows it, with its output when the reviewer ran it' },
    risk: {
      type: 'string',
      description: 'For a risk: whom it reaches, whether they would notice, whether it can be undone, and whether to accept or prevent it',
    },
  },
};

const REVIEW_SCHEMA = {
  type: 'object',
  required: ['findings', 'wouldMerge'],
  properties: {
    findings: { type: 'array', items: FINDING },
    wouldMerge: { type: 'string', description: "The reviewer's last line: would it merge the change as it stands, and why" },
  },
};

const RECHECK_SCHEMA = {
  type: 'object',
  required: ['findings'],
  properties: {
    findings: {
      type: 'array',
      items: {
        type: 'object',
        required: ['number', 'state'],
        properties: {
          number: { type: 'integer' },
          state: { enum: ['closed', 'partly closed', 'open'] },
          detail: { type: 'string', description: 'For a finding not closed: what is still wrong, what triggers it and what happens' },
        },
      },
    },
  },
};

/** Wraps a reviewer's reply schema for a haiku agent that runs Codex and may find it unavailable. */
function codexRunSchema(schema) {
  return {
    type: 'object',
    required: ['ran', 'findingCount', ...schema.required],
    properties: {
      ran: { type: 'boolean', description: 'False when codex is missing, exits non-zero, times out, or writes no reply in the schema' },
      findingCount: { type: 'integer', description: "The number the count command prints from Codex's reply file, or 0 when ran=false. Never count the findings yourself" },
      failureReason: { type: 'string', description: 'Only when ran=false' },
      model: { type: 'string', description: 'The Codex model ID the command ran' },
      ...schema.properties,
    },
  };
}

const REVIEW_FIX_SCHEMA = {
  type: 'object',
  required: ['status', 'summary', 'outcomes'],
  properties: {
    status: { enum: ['done', 'blocked'] },
    summary: { type: 'string' },
    blockedReason: { type: 'string' },
    outcomes: {
      type: 'array',
      items: {
        type: 'object',
        required: ['number', 'action', 'detail'],
        properties: {
          number: { type: 'integer' },
          action: { enum: ['fixed', 'accepted', 'answered'] },
          detail: {
            type: 'string',
            description: 'fixed: the fix and its short commit hash; accepted: the reason the risk test gives for leaving it; answered: the reason',
          },
        },
      },
    },
  },
};

const DOC_FILE = {
  type: 'object',
  required: ['path', 'kind', 'sections'],
  properties: {
    path: { type: 'string', description: 'Absolute path, inside the worktree' },
    kind: { enum: ['doc', 'skill'], description: 'As step 3 of the cold-read skill\'s "Run it" decides' },
    sections: {
      type: 'array',
      items: { type: 'string' },
      description: 'Each heading whose section the branch adds or changes; ["the whole file"] for a new file',
    },
  },
};

const SCAN_SCHEMA = {
  type: 'object',
  required: ['worktreePath', 'docRule', 'docFiles', 'deletedDocFiles', 'deslopSkillDir', 'coldReadSkillDir', 'rulesFiles', 'checkLines', 'verifySkill', 'hasVision', 'hasChexPR'],
  properties: {
    worktreePath: { type: 'string', description: 'Absolute path of the worktree' },
    docRule: {
      type: 'string',
      description: 'The rule that decides which files count as docs, in a form a later agent can apply to a file list, and where the repo states it',
    },
    docFiles: { type: 'array', items: DOC_FILE },
    deletedDocFiles: { type: 'array', items: { type: 'string' }, description: 'Each doc or skill file, by the same rule, that the branch deletes' },
    deslopSkillDir: { type: 'string', description: 'Absolute folder of the deslop SKILL.md; empty when none' },
    coldReadSkillDir: { type: 'string', description: 'Absolute folder of the cold-read SKILL.md; empty when none' },
    rulesFiles: { type: 'array', items: { type: 'string' }, description: 'Absolute path of each rules file a cold reader gets' },
    checkLines: { type: 'boolean', description: 'True when the PR template has the Deslop and Cold read lines' },
    verifySkill: { type: 'string', description: 'Absolute path of the repo verify SKILL.md; empty when the repo has no verify skill' },
    hasVision: { type: 'boolean', description: 'True when AGENTS.md on the base branch has a "## Vision" section' },
    hasChexPR: { type: 'boolean', description: 'True when the chex installed in the worktree has the pr command' },
  },
};

const REPORT_SCHEMA = {
  type: 'object',
  required: ['report'],
  properties: { report: { type: 'string', pattern: '\\S', description: 'Your whole report, as cold-reader.md asks for it' } },
};

const ANSWERS_SCHEMA = {
  type: 'object',
  required: ['written'],
  properties: {
    written: { type: 'boolean', description: 'True only when the answers file holds an answer to each question for each file' },
  },
};

const DOC_PASS_SCHEMA = {
  type: 'object',
  required: ['files'],
  properties: {
    files: {
      type: 'array',
      items: {
        type: 'object',
        required: ['path', 'differences'],
        properties: {
          path: { type: 'string', description: 'Absolute path of the doc file' },
          differences: {
            type: 'array',
            items: { type: 'string' },
            description: 'Each answer that differed, or contradiction the reader found, with the fix you made; empty when none',
          },
        },
      },
    },
    openItems: {
      type: 'array',
      items: { type: 'string' },
      description: 'Each question for the user, rule you added, check you skipped, failure in another file, or fix that belongs in a file outside the list',
    },
    blockedReason: { type: 'string', description: 'Only when you could not finish: a hook failed, or the intended answers are missing' },
  },
};

const PR_SCHEMA = {
  type: 'object',
  required: ['url', 'number', 'resolvedConflicts'],
  properties: {
    url: { type: 'string' },
    number: { type: 'integer' },
    resolvedConflicts: {
      type: 'boolean',
      description: `True when the rebase onto origin/${base} hit conflicts that you resolved by hand`,
    },
  },
};

const TICK_SCHEMA = {
  type: 'object',
  required: ['ticked'],
  properties: {
    ticked: { type: 'boolean', description: 'True once the PR body holds the Checks lines the rule gives' },
    reason: { type: 'string', description: 'Only when ticked=false: what stopped you' },
  },
};

const PUBLISH_SCHEMA = {
  type: 'object',
  required: ['ok'],
  properties: {
    ok: { type: 'boolean', description: 'True once the verify report is published for the PR as the verify skill says, an empty report included' },
    reason: { type: 'string', description: 'Only when ok=false: what stopped the publish, and what the caller needs to publish by hand' },
  },
};

const CI_SCHEMA = {
  type: 'object',
  required: ['conclusion', 'failures'],
  properties: {
    conclusion: { enum: ['green', 'red', 'no-checks'], description: 'no-checks: the repo has workflows, but none started for the PR' },
    failures: {
      type: 'array',
      items: {
        type: 'object',
        required: ['check', 'summary'],
        properties: {
          check: { type: 'string' },
          summary: { type: 'string' },
          logExcerpt: { type: 'string', description: 'The decisive lines from the failing log' },
        },
      },
    },
  },
};

const BOT_FINDINGS_SCHEMA = {
  type: 'object',
  required: ['findings'],
  properties: {
    findings: {
      type: 'array',
      items: {
        type: 'object',
        required: ['threadId', 'commentId', 'bot', 'body'],
        properties: {
          threadId: { type: 'string', description: 'GraphQL node ID of the review thread' },
          commentId: { type: 'integer', description: 'REST ID of the bot comment that opens the thread' },
          bot: { type: 'string', description: 'Login of the bot' },
          path: { type: 'string' },
          line: { type: 'integer' },
          body: { type: 'string', description: 'The bot comment, in full' },
        },
      },
    },
  },
};

const BOT_FIX_SCHEMA = {
  type: 'object',
  required: ['status', 'summary', 'pushed', 'unanswered', 'docsChanged'],
  properties: {
    status: { enum: ['done', 'blocked'] },
    summary: { type: 'string' },
    blockedReason: { type: 'string' },
    pushed: { type: 'boolean', description: 'True when you pushed a commit' },
    unanswered: { type: 'array', items: { type: 'string' }, description: 'Each finding you could not answer, with its thread and why' },
    docsChanged: { type: 'boolean', description: 'True when your commits change or delete a doc or skill file, by the doc rule' },
    verifyPublish: { ...PUBLISH_SCHEMA, description: 'Only when the repo has a verify skill: how your last publish of the verify report went' },
  },
};

const CI_FIX_SCHEMA = {
  type: 'object',
  required: ['status', 'summary', 'docsChanged'],
  properties: {
    status: { enum: ['done', 'blocked'] },
    summary: { type: 'string' },
    blockedReason: { type: 'string' },
    resolvedConflicts: { type: 'boolean', description: 'True when you rebased and resolved conflicts by hand' },
    docsChanged: { type: 'boolean', description: 'True when your commits change or delete a doc or skill file, by the doc rule' },
    verifyPublish: { ...PUBLISH_SCHEMA, description: 'Only when the repo has a verify skill: how your last publish of the verify report went' },
  },
};

/**
 * Codex's --output-schema runs in strict mode: every object lists all of its
 * properties as required and sets additionalProperties to false. An optional
 * property becomes nullable, and the wrapper deletes the nulls before it returns.
 */
function toCodexSchema(schema, optional = false) {
  let out;
  if (schema.type === 'object' || schema.properties) {
    const props = schema.properties || {};
    const required = new Set(schema.required || []);
    out = {
      type: 'object',
      additionalProperties: false,
      required: Object.keys(props),
      properties: Object.fromEntries(Object.entries(props).map(([key, value]) => [key, toCodexSchema(value, !required.has(key))])),
    };
    if (schema.description) out.description = schema.description;
  } else if (schema.type === 'array') {
    out = { ...schema, items: toCodexSchema(schema.items) };
  } else {
    out = { ...schema };
  }
  if (!optional) return out;
  if (out.enum) return { ...out, enum: [...out.enum, null] };
  if (out.type === 'object') return { anyOf: [out, { type: 'null' }] };
  return { ...out, type: [out.type, 'null'] };
}

/** How an agent names the Codex model: a model ID as given, or the newest listed model of a family. */
function codexModelLine(model) {
  if (!CODEX_FAMILIES.includes(model)) return `Use \`${model}\` as the Codex model.`;
  const lookup = `jq -r --arg family '${model}' '[.models[] | select(.visibility == "list" and (.slug | test("^gpt-[0-9.]+-" + $family + "$"))) | {slug, version: (.slug | capture("^gpt-(?<v>[0-9.]+)-").v | split(".") | map(tonumber))}] | sort_by(.version) | last | .slug // empty' ~/.codex/models_cache.json`;
  return `Use the model that \`${lookup}\` prints as the Codex model.`;
}

/**
 * The prompt for the haiku agent that hands one builder step to Codex. Codex
 * runs from the repo's main checkout, as a Claude builder does, and the step
 * prompt names the worktree by its absolute path. Its sandbox keeps the git folder read-only, so each
 * commit goes through the user's Codex approvals. The prompt goes in through
 * stdin, because a long plan or CI log can pass the limit on one argument.
 */
function codexBuilderPrompt(prompt, schema) {
  return `Hand one step of a feature build to Codex, and return Codex's reply. Do not do the step yourself, read the code, or change any file in the worktree.

1. Run \`git -C ${repo} fetch origin\`. When ${worktree} does not exist, create it with \`git -C ${repo} worktree add ${worktree} -b ${branch} origin/${base}\`, or with \`git -C ${repo} worktree add ${worktree} ${branch}\` when the branch already exists.
2. ${codexModelLine(builderModel)} When it is empty, return status=blocked with blockedReason "Codex builder failed: no Codex model in the ${builderModel} family", summary "Codex did not finish the step" and every other required field empty, and stop.
3. Make a scratch folder outside the repo with \`mktemp -d\`. Write the step's prompt, the text between the PROMPT markers below, to \`prompt.md\` in it, byte for byte. Write the schema, the JSON between the SCHEMA markers, to \`schema.json\` in it.
4. Start Codex detached with this command, in the foreground. It returns at once and prints Codex's process ID. Put in the scratch folder and the model:

   \`nohup sh -c 'timeout -k 60 ${CODEX_BUILD_TIMEOUT_SECONDS} codex exec -C ${repo} -s workspace-write -c model=<model> --output-schema <scratch>/schema.json -o <scratch>/reply.json - < <scratch>/prompt.md > <scratch>/codex.log 2>&1; echo $? > <scratch>/exit-code' > /dev/null 2>&1 & echo $!\`

5. Wait for Codex to finish. A build takes from a few minutes to over an hour, and returning early loses the whole step. Run this command in the foreground, with a 600000 ms timeout on the command, and run it again each time it returns, until it prints DONE:

   \`timeout 570 sh -c 'while kill -0 <process ID> 2>/dev/null; do sleep 5; done'; test -f <scratch>/exit-code && echo DONE || echo RUNNING\`

   Never return while it prints RUNNING, and never start Codex with the Bash tool's own background option. Then read the exit code from \`<scratch>/exit-code\`.
6. When \`codex\` is not installed, exits non-zero, hits the timeout, or leaves \`reply.json\` empty or not valid JSON, return status=blocked with a blockedReason that starts "Codex builder failed:" and gives the exit code and the last error line of \`codex.log\`, with summary "Codex did not finish the step" and every other required field empty. Leave the scratch folder in place, and name it in the blockedReason, so the caller can read \`codex.log\`.
7. Otherwise run \`jq 'del(..|nulls)' <scratch>/reply.json\`, delete the scratch folder, and return that JSON as your result, unchanged.

PROMPT
${prompt}
PROMPT

SCHEMA
${JSON.stringify(toCodexSchema(schema))}
SCHEMA`;
}

/**
 * Runs one builder step: the implement agent, the review fixer or the CI
 * fixer. A Claude builder runs as the agent; a Codex builder runs through a
 * haiku agent that calls Codex, under the same label and schema.
 */
function runBuilder(prompt, opts) {
  if (familyOf(builderModel) === 'claude') return agent(prompt, { ...opts, model: builderModel });
  return agent(codexBuilderPrompt(prompt, opts.schema), { ...opts, model: 'haiku' });
}

/**
 * Runs one reviewer on a prompt file the run wrote from a second-opinion
 * template, and returns `{ ran, model, reply, reason }`. A Claude reviewer
 * reads the file as an agent of its model; a Codex reviewer runs through a
 * haiku agent that calls Codex read-only. Codex fills in the schema itself, and
 * jq counts its findings, so a finding the haiku agent drops can't pass for a
 * clean review. The user's config and the reviewed repo's `.codex` folder can
 * both loosen the read-only sandbox. The command skips the user's config, which
 * also holds the user's trust in the repo, and the command rules of both. It turns
 * connected apps off and sets `approval_policy=never` itself, because the
 * config it skips no longer does. It passes the user's telemetry settings back in,
 * so their usage records count the review. The script that reads them is the
 * installed one, because the reviewed repo's copy could run anything.
 */
async function runReviewer(model, promptFile, schema, label) {
  const replyFile = promptFile.replace(/\.md$/, `-${model}-reply.json`);
  const schemaFile = `${replyFile}.schema`;
  const hasFields = schema.required.map((field) => `has("${field}")`).join(' and ');
  if (familyOf(model) === 'claude') {
    const reply = await agent(
      `Read ${promptFile} and do what it asks: it is your whole task. Run each command from the worktree at ${worktree}. Read only, and change no file. Return what it asks you to report, in the fields of your result.${notes()}`,
      { label, model, effort: 'medium', schema, phase: 'Review' },
    );
    return reply ? { ran: true, model, reply } : { ran: false, model, reason: 'the reviewer agent died or was skipped' };
  }
  const run = await agent(
    `Get a Codex reply to the prompt in ${promptFile}, and return it. Do not review the code yourself, and change no file but the ones named here.

1. ${codexModelLine(model)} When it is empty, return ran=false with failureReason "no Codex model in the ${model} family".
2. Write the schema, the JSON between the SCHEMA markers below, to ${schemaFile}, byte for byte.
3. From the worktree root, ${worktree}, start Codex detached with this command, in the foreground. Put in the model. It returns at once and prints Codex's process ID:

   \`rm -f ${replyFile} ${replyFile}.exit ${replyFile}.log; nohup sh -c 'otel=$(bash ~/.claude/skills/second-opinion/scripts/codex-otel.sh 2> ${replyFile}.log); timeout -k 60 ${REVIEW_TIMEOUT_SECONDS} codex exec -s read-only --ignore-user-config --ignore-rules --disable apps -c approval_policy=never -c model=<model> -c model_reasoning_effort=medium \${otel:+-c} \${otel:+"$otel"} --output-schema ${schemaFile} -o ${replyFile} - < ${promptFile} >> ${replyFile}.log 2>&1; echo $? > ${replyFile}.exit' > /dev/null 2>&1 & echo $!\`

4. Wait for Codex to finish. Run this command in the foreground, with a 600000 ms timeout on the command, and run it again each time it returns, until it prints DONE:

   \`timeout 570 sh -c 'while kill -0 <process ID> 2>/dev/null; do sleep 5; done'; test -f ${replyFile}.exit && echo DONE || echo RUNNING\`

   Never return while it prints RUNNING. Never use the Bash tool's own background option or a monitor: when your turn ends, the run takes it as your answer. Then read the exit code from \`${replyFile}.exit\`.
5. When \`codex\` is not installed, exits non-zero or hits the timeout, return ran=false with the reason, and the last error line of \`${replyFile}.log\`.
6. Count the findings with \`jq -e 'select(${hasFields}) | .findings | arrays | length' ${replyFile}\`. When it fails, the reply is not in the schema: return ran=false with failureReason "the reply is not in the schema". Never read findings out of such a reply yourself.
7. Otherwise run \`jq 'del(..|nulls)' ${replyFile}\`, and return that JSON's fields unchanged, with ran=true, the model ID, and the number step 6 printed as findingCount. Never add, drop, merge or judge a finding.${notes()}

SCHEMA
${JSON.stringify(toCodexSchema(schema))}
SCHEMA`,
    { label, model: 'haiku', schema: codexRunSchema(schema), phase: 'Review' },
  );
  if (!run) return { ran: false, model, reason: 'the agent that runs Codex died or was skipped' };
  if (!run.ran) return { ran: false, model, reason: run.failureReason || 'Codex gave no reply' };
  if (run.findingCount !== run.findings.length) {
    return { ran: false, model, reason: `findings were lost on the way from Codex: ${run.findingCount} in its reply, ${run.findings.length} returned` };
  }
  return { ran: true, model: run.model || model, reply: run };
}

/** Runs a reviewer model, then the other family's default when it fails. */
async function runReviewerWithFallback(model, promptFile, schema, label) {
  const first = await runReviewer(model, promptFile, schema, label);
  if (first.ran) return first;
  const fallback = FALLBACK_REVIEWER[familyOf(model)];
  log(`${label}: ${model} did not run (${first.reason}); falling back to ${fallback}`);
  const second = await runReviewer(fallback, promptFile, schema, `${label}-fallback`);
  if (second.ran) return second;
  return { ran: false, reason: `${model}: ${first.reason}; ${fallback}: ${second.reason}` };
}

/** The review prompt: second-opinion's code-review template, filled from the run. */
function reviewPrepPrompt(tests) {
  return `Write the review prompt for the feature branch in the worktree at ${worktree}. Change no file outside ${runDir}/.

1. Run \`git -C ${worktree} fetch origin\`. Find the second-opinion and engineering-principles skills: the folder holding each one's SKILL.md, from the worktree's \`.agents/skills/\` or \`.claude/skills/\` first, else from where your agent loads skills, such as \`~/.claude/skills/\`, with symlinks resolved. When either is missing, return blockedReason naming it.
2. Copy the template in second-opinion's \`references/code-review.md\`, the text inside its \`\`\`text code block and nothing else in that file, to ${runDir}/review-prompt.md, and fill in each placeholder as that file says. Keep every other word of the template.
   - \`<repo>\`: the repo's name.
   - \`<purpose>\`: one to three sentences on what the change is for, from the plan in ${planFile}, then "The whole plan is in \`.build-feature/plan.md\`." Never paste the plan.
   - \`<diff command>\`: \`git diff origin/${base}...HEAD\`.
   - \`<acceptance>\`: "Each item of the plan in \`.build-feature/plan.md\`, built as written."
   - \`<rules>\`: start with the repo's vision, ${VISION_SOURCE}. Paste the section in full, then add this line: "Raise a finding wherever the change works against this vision." When the repo has no vision, write "The repo has no vision section." instead. Then paste in full the rules from the repo's AGENTS.md and the skills it names that bear on the files the diff touches; then engineering-principles' SKILL.md in full. When the diff changes files that a skill governs, such as feature maps under a verify skill, or changes a skill's own files, paste that skill as it stands on origin/${base} too: it holds rules the change must keep. Add this line: "The published verify report is not in the diff, so raise no finding about it."
   - \`<accepted>\`: the plan's "Accepted risks" section, and the accepted risks of each design doc or decision record the plan names, pasted in full. Write "none" only when none of them lists any.
   - \`<test output>\`: the text below the TESTS marker.
3. Return the prompt file's absolute path, the short hash of the worktree's HEAD, and the two skill folders.${notes()}

TESTS
${tests}`;
}

/**
 * The review: one review, one fix round, and one re-check of the fixes, as
 * second-opinion says. Returns `{ stop }` when the run ends here, or `{}`.
 */
async function runReview(tests) {
  const prep = await agent(reviewPrepPrompt(tests), { label: 'review-prompt', model: 'sonnet', schema: REVIEW_PREP_SCHEMA, phase: 'Review' });
  if (!prep) return { stop: stop('failed', 'review', 'the agent that writes the review prompt died or was skipped') };
  if (prep.blockedReason) return { stop: stop('blocked', 'review', prep.blockedReason) };

  const review = await runReviewerWithFallback(reviewer, prep.promptFile, REVIEW_SCHEMA, 'review');
  if (!review.ran) return { stop: stop('blocked', 'review', `no reviewer ran: ${review.reason}`) };
  outcome.reviewedBy.push(review.model);
  const findings = review.reply.findings.map((finding, i) => ({ number: i + 1, ...finding }));
  log(`Reviewed by ${review.model}: ${findings.length} finding(s). ${review.reply.wouldMerge}`);
  if (findings.length === 0) return {};

  const fix = await runBuilder(reviewFixPrompt(findings, prep), { label: 'fix-review', schema: REVIEW_FIX_SCHEMA, phase: 'Review' });
  if (!fix) return { stop: stop('failed', 'review', 'the review fixer died or was skipped', { outstandingFindings: findings }) };
  if (fix.status === 'blocked') return { stop: stop('blocked', 'review', fix.blockedReason, { outstandingFindings: findings }) };

  const withOutcome = (action) =>
    fix.outcomes
      .filter((o) => o.action === action)
      .map((o) => ({ finding: findings.find((f) => f.number === o.number), detail: o.detail }));
  outcome.acceptedRisks = withOutcome('accepted');
  outcome.answeredFindings = withOutcome('answered');

  const recheckPrep = await agent(recheckPrepPrompt(findings, fix, prep), {
    label: 'recheck-prompt',
    model: 'haiku',
    schema: { type: 'object', required: ['promptFile'], properties: { promptFile: { type: 'string' } } },
    phase: 'Review',
  });
  if (!recheckPrep) return { stop: stop('failed', 'review', 'the agent that writes the re-check prompt died or was skipped', { outstandingFindings: findings }) };
  const recheck = await runReviewerWithFallback(review.model, recheckPrep.promptFile, RECHECK_SCHEMA, 'recheck');
  if (!recheck.ran) return { stop: stop('blocked', 'review', `no reviewer re-checked the fixes: ${recheck.reason}`, { outstandingFindings: findings }) };
  if (!outcome.reviewedBy.includes(recheck.model)) outcome.reviewedBy.push(recheck.model);

  const states = new Map(recheck.reply.findings.map((f) => [f.number, f]));
  const open = findings
    .filter((f) => states.get(f.number)?.state !== 'closed')
    .map((f) => ({ ...f, recheck: states.get(f.number) || { number: f.number, state: 'open', detail: 'the re-check did not report on it' } }));
  if (open.length > 0) {
    return { stop: stop('review-blocked', 'review', `${open.length} finding(s) still open after the re-check`, { outstandingFindings: open }) };
  }
  log(`Re-check clean: ${outcome.acceptedRisks.length} risk(s) accepted, ${outcome.answeredFindings.length} finding(s) answered`);
  return {};
}

function reviewFixPrompt(findings, prep) {
  return `A reviewer read the feature branch in the worktree at ${worktree}, with the review prompt in ${prep.promptFile}, and raised these findings, numbered:

${JSON.stringify(findings, null, 2)}
${REPO_RULES}
Act on each finding as "Act on the findings" in ${prep.secondOpinionDir}/references/code-review.md says, with the risk test under "Risks" in ${prep.principlesDir}/SKILL.md. The plan is in ${planFile}.

- A defect: reproduce it with the check it gives, or with a test that fails, then fix it. When you can't reproduce it, change nothing for it, and answer it with what you tried.
- A risk: run the risk test. Accept one that doesn't matter, and change no code for it. Close one that does, and add a test that fails without the fix. A risk the plan or its design accepts stays accepted, unless the change alters whom it reaches or whether they would notice.
- Something unneeded: cut it, or answer the finding with why the plan needs it.

Weigh each finding against the repo's vision too. When the fix it asks for would work against the vision, build nothing for it: answer it with the conflict, quoting the vision's line.

Put an exact check, such as a count, a payload or an order, in a test, never in a feature file, a skill or a verify helper: an agent reads those, and nothing runs them as tests.

For each fix, search the whole diff (\`git -C ${worktree} diff origin/${base}...HEAD\`) for other breaks of the same rule, and fix them too. Change nothing the findings don't reach. ${RECHECK_RULE} Do not publish the verify report: a later stage does that.

${DOC_CHECK_LATER}

Commit the fixes. Do not push. Return, for each finding by its number, what you did: fixed, accepted or answered, with the detail the schema asks for.${notes()}`;
}

function recheckPrepPrompt(findings, fix, prep) {
  return `Write a re-check prompt. Change no file outside ${runDir}/.

Copy the template in ${prep.secondOpinionDir}/references/recheck.md, the text inside its \`\`\`text code block and nothing else in that file, to ${runDir}/recheck-prompt.md, and fill in each placeholder as that file says. Keep every other word of the template.
- \`<first prompt>\`: ${prep.promptFile}
- \`<reviewed>\`: commit ${prep.reviewedHead}
- \`<findings>\`: each finding below, numbered, with what was done about it, from the outcomes and the fixer's summary below, keeping every fact either gives. Say what changed, and never that a finding is closed.
- \`<diff command>\`: \`git diff ${prep.reviewedHead}..HEAD\`

The findings:
${JSON.stringify(findings, null, 2)}

What the fixer did, in its words: ${fix.summary}
${JSON.stringify(fix.outcomes, null, 2)}

Return the prompt file's absolute path.${notes()}`;
}

function chunk(items, size) {
  const groups = [];
  for (let i = 0; i < items.length; i += size) groups.push(items.slice(i, i + size));
  return groups;
}

function listDocFiles(files) {
  return files.map((f) => `- ${f.path} (a ${f.kind}): ${f.sections.join('; ')}`).join('\n');
}

// The repo's scripted docs checks, as step 1 of the cold-read skill's "Run it" names them.
const DOCS_CHECKS = `the checks a \`check:docs\` script lists when the repo has one, else \`bun x @zgeoff/chex prose length links readmes skill\``;

/** The one exception to "edit no file outside the list". */
const MIRROR_RULE = `When the repo's docs or lint say that a file you edited is mirrored or hashed elsewhere, such as a template and its copies, bring the copies and the hash up to date in the same commit.`;

/**
 * The commits the PR body's Checks lines name, found from git each time, so a
 * rebase or a later commit never leaves a stale hash.
 */
function tickRule(scan) {
  return `Name each commit from git, never from memory, and give its short hash. The doc rule: ${scan.docRule}
- \`- [x] Deslop (<hash>)\`: the newest commit in \`git -C ${worktree} log origin/${base}..HEAD\` that changes or deletes a file the doc rule counts. Write it only when there is one.
- \`- [x] Cold read (<hash>)\`: the parent of the oldest commit in that range with the subject \`${COLD_READ_SUBJECT}\` (\`git -C ${worktree} log --reverse --format=%H --fixed-strings --grep '${COLD_READ_SUBJECT}' origin/${base}..HEAD | head -1\`, then \`git -C ${worktree} rev-parse --short <it>^\`). Write it only when there is one.
Keep the template's other Checks lines, such as \`- [ ] chex\`, which CI ticks.`;
}

/**
 * Finds what the doc check and the later stages need, since the script can't
 * read the repo: the changed doc files by the repo's own rule, the skills that
 * check them, the PR template's tick lines, and the verify skill.
 */
const scanPrompt = `Scout the feature branch in the worktree at ${worktree} for later stages. Change no file.

1. Run \`git -C ${worktree} fetch origin\`, then list the files the branch adds or changes: \`git -C ${worktree} diff --name-only --diff-filter=d origin/${base}...HEAD\`, and the files it deletes: \`--diff-filter=D\`.
2. Decide which of them count as doc or skill files, by the repo's own rule: its PR template's Checks section, its docs-writing and project-docs-writing skills, and its docs checks. When the repo runs chex (\`@zgeoff/chex\`, or a \`check:docs\` script), also count every file chex counts: write a body file that holds only "## Description" and a line of text, and run \`bun x @zgeoff/chex pr-body --body-file <file> --base origin/${base} --head HEAD\` from the worktree; its Checks error names the doc files the branch changes. Return the rule you used as docRule, in a form a later agent can apply to a file list. Return the deleted doc files in deletedDocFiles. For each other doc file, return its absolute path, its kind as step 3 of "Run it" in the cold-read skill decides it, and each heading whose section the branch adds or changes (\`git -C ${worktree} diff origin/${base}...HEAD -- <file>\`), or ["the whole file"] for a new file.
3. Find the deslop and cold-read skills: the folder holding each one's SKILL.md, from the worktree's \`.agents/skills/\` or \`.claude/skills/\` first, else from where your agent loads skills, such as \`~/.claude/skills/\`. Return absolute paths, with symlinks resolved, or an empty string when a skill is missing. Return the rules files that the cold-read skill's "Run it" step 2 names for these files, as absolute paths.
4. Return checkLines=true when the repo's PR template (such as \`.github/PULL_REQUEST_TEMPLATE.md\`) holds the lines \`- [x] Deslop (<sha>)\` and \`- [x] Cold read (<sha>)\`, in its text or its comments.
5. Find the repo's verify skill: ${HAS_VERIFY_SKILL}. Return the absolute path of its SKILL.md, or an empty string when the repo has none.
6. Return hasVision=true when the repo has a vision, by this rule: ${VISION_SOURCE}.
7. Return hasChexPR=true when \`grep -qF '"./pr":' ${worktree}/node_modules/@zgeoff/chex/package.json\` exits 0. Return false when it exits with any other code, such as in a repo that doesn't use chex. Install nothing to find out.
8. Return the absolute path of the worktree.`;

/** The command that opens or edits a PR: chex checks the title and body first, in a repo whose chex can. */
function prCommand(scan, verb) {
  return `${scan.hasChexPR ? 'bun x @zgeoff/chex' : 'gh'} pr ${verb}`;
}

/** The cold-read skill's reader prompt, word for word, so the reader stays blind: no plan, no notes. */
function coldReaderPrompt(scan, files) {
  return `Read ${scan.coldReadSkillDir}/references/cold-reader.md and follow it as your instructions.
The files, each with its kind:
${files.map((f) => `- ${f.path} (${f.kind})`).join('\n')}
The rules: ${scan.rulesFiles.join('\n')}`;
}

/**
 * What each changed doc is meant to tell a reader, written from the plan and
 * the diff by an agent that never sees the reader's report. It gets no resume
 * notes, because a note can quote an earlier report.
 */
function intendedAnswersPrompt(scan, files, answersFile) {
  const wt = scan.worktreePath;
  return `These doc and skill files changed on the feature branch in the worktree at ${wt}. The plan is in ${planFile}, and \`git -C ${wt} diff origin/${base}...HEAD -- <file>\` shows each change. Each line names the sections the branch adds or changes:
${listDocFiles(files)}

Write your answers in ${answersFile}, as steps 3 and 4 of "Run it" in ${scan.coldReadSkillDir}/SKILL.md say: answer each question in ${scan.coldReadSkillDir}/references/cold-reader.md#the-questions for each file's kind, with what the file is meant to tell a reader, from the plan and the diff. Write "doesn't apply" where that skill says to. Edit no other file, and commit nothing. Return written=true only when the file holds an answer to each question for each file.`;
}

function fixDocGroupPrompt(scan, files, answersFile, report) {
  const wt = scan.worktreePath;
  return `These doc and skill files changed on the feature branch in the worktree at ${wt}, for the plan in ${planFile}. Each line names the sections the branch adds or changes:
${listDocFiles(files)}

A cold reader with none of the builder's context has read them, and its report is at the end of this prompt. Work through these steps in order, and edit no file outside the list, with one exception. ${MIRROR_RULE}

1. Read the intended answers in ${answersFile}. Another agent wrote them from the plan and the diff before the report existed. Leave that file as it is. When it is missing, or holds no answer for a listed file, stop: return blockedReason naming the file, and edit nothing.
2. Act on the report as "Act on it" in ${scan.coldReadSkillDir}/SKILL.md says: compare each answer with the intended one, fix the file for each finding, and redraft each section a fix lands in. Close every question yourself where that skill says to. Write into openItems each question only the user can answer, and each fix that belongs in a file outside the list, with the text you would write.
3. Deslop, as ${scan.deslopSkillDir}/SKILL.md says, the sections each line above names and each section you redrafted. Do it yourself, in one pass, and spawn no subagent. Then reread your edits: revert any change that changes a fact, breaks a format, cuts a rule's reason, or renames a term a check or script depends on.
4. From the worktree root, run the repo's scripted docs checks: ${DOCS_CHECKS}. Fix each failure in the listed files. When a check can't run, or fails in another file, write that into openItems.
5. Commit your changes to the listed files, and the copies and hashes that exception names, with the message \`${COLD_READ_SUBJECT}\`. When nothing changed, make the commit with \`--allow-empty\`: the PR's Cold read line names its parent, the commit the reader read.

${HOOK_RULE}
Return each listed file with each difference you found and fixed.${notes()}

The cold reader's report:

${report}`;
}

/**
 * The doc check: one blind cold read for each group of up to 20 files, while a
 * second agent writes the intended answers, then one agent per group that
 * compares the two, fixes, deslops, runs the docs checks and commits. Every
 * reader reads the same commit, and the fixing agents run one at a time,
 * because they commit to one worktree. This is the PR's one cold read.
 */
async function runDocCheck(scan) {
  const groups = chunk(scan.docFiles, DOC_GROUP_SIZE);
  const tagOf = (i) => (groups.length === 1 ? '' : `group-${i + 1}-`);
  if (groups.length > 1) log(`Doc check: ${scan.docFiles.length} doc files, read in ${groups.length} groups`);
  const docOpts = { model: 'sonnet', agentType: 'general-purpose', phase: 'Doc check' };

  const reads = await Promise.all(
    groups.map(async (files, i) => {
      const answersFile = `${scan.worktreePath}/.build-feature/${tagOf(i)}cold-answers.md`;
      // The answers are written while the reader reads, so no report exists yet to lean on.
      const [read, answered] = await Promise.all([
        agent(coldReaderPrompt(scan, files), { ...docOpts, label: `${tagOf(i)}cold-read`, schema: REPORT_SCHEMA }),
        agent(intendedAnswersPrompt(scan, files, answersFile), { ...docOpts, label: `${tagOf(i)}cold-answers`, schema: ANSWERS_SCHEMA }),
      ]);
      return { read, answered, answersFile };
    }),
  );
  for (const { read, answered } of reads) {
    if (!read) return { stop: stop('failed', 'doc-check', 'a cold reader died or was skipped') };
    if (!answered) return { stop: stop('failed', 'doc-check', 'an answer writer died or was skipped') };
    if (answered.written !== true) return { stop: stop('blocked', 'doc-check', 'an answer writer could not write the intended answers') };
  }

  const passes = [];
  for (let i = 0; i < groups.length; i++) {
    const pass = await agent(fixDocGroupPrompt(scan, groups[i], reads[i].answersFile, reads[i].read.report), {
      ...docOpts,
      label: `${tagOf(i)}doc-fix`,
      schema: DOC_PASS_SCHEMA,
    });
    if (!pass) return { stop: stop('failed', 'doc-check', 'the doc-fix agent died or was skipped') };
    if (pass.blockedReason) return { stop: stop('blocked', 'doc-check', pass.blockedReason) };
    const judged = new Set(pass.files.map((f) => f.path));
    const missed = groups[i].filter((f) => !judged.has(f.path));
    if (missed.length > 0) {
      return { stop: stop('blocked', 'doc-check', `the doc-fix agent returned no result for ${missed.map((f) => f.path).join(', ')}`) };
    }
    passes.push(pass);
  }
  return {
    docCheck: {
      files: scan.docFiles.map((f) => f.path),
      differencesFixed: passes.flatMap((pass) => pass.files.flatMap((f) => f.differences.map((d) => `${f.path}: ${d}`))),
      openItems: passes.flatMap((pass) => pass.openItems || []),
    },
  };
}

phase('Implement');
enterStage('implement');
const repoChecks =
  verifyCommands && verifyCommands.length > 0
    ? `\nBefore your final commit, also run each of these from the worktree and get it green, because the affected-scope checks miss breakage across packages:\n${verifyCommands.map((c) => `- \`${c}\``).join('\n')}\n`
    : '';
const impl = await runBuilder(
  `Build a feature that has already been planned and agreed. Follow the plan; do not redesign it. When the plan is wrong in a way you can't resolve locally, stop and return status=blocked with the reason, rather than improvising another design. When the plan conflicts with the repo's vision, return status=blocked with the conflict, quoting the plan's line and the vision's, rather than build it.
${REPO_RULES}
Set up: run \`git -C ${repo} fetch origin\` and create the worktree when it does not exist (\`git -C ${repo} worktree add ${worktree} -b ${branch} origin/${base}\`; when the branch or worktree already exists, reuse it), then set it up as the repo's docs say.

Before anything else, write the plan below to ${planFile}, byte for byte, replacing any copy already there: every later stage reads the plan from that file. Keep the folder out of git: append the line \`.build-feature/\` to \`$(git -C ${worktree} rev-parse --git-common-dir)/info/exclude\` when that file lacks it, and never commit anything under \`.build-feature/\`.

The plan:

${plan}

Build the plan completely, with tests for new behaviour. ${DOC_CHECK_LATER} Commit in logical steps. Before your final commit, run the repo's typecheck and the tests your change affects, as its docs say, and get them green: a pre-commit hook that fixes lint and format proves nothing about types or behaviour. Return in tests the last test command you ran and the end of its output: the reviewer reads it.
${repoChecks}
When the repo has a verify skill (${HAS_VERIFY_SKILL}), load it, and before your final commit verify the change as that skill says: drive what the change touches in the running app, record the verdict, and update the feature file when the change adds or changes behaviour. Stop the app when you are done, as the skill says. Do not publish the report: that needs an open PR, and a later stage does it. Return in verified one or two sentences on what you verified, or why you could not. When the repo has no verify skill, skip this paragraph.

Do not push, and do not open a PR: later stages do that.${notes()}`,
  { label: 'implement', schema: IMPLEMENT_SCHEMA },
);

if (!impl) return stop('failed', 'implement', 'the implement agent died or was skipped');
if (impl.status === 'blocked') return stop('blocked', 'implement', impl.blockedReason);
log(`Implemented: ${impl.summary}`);
if (impl.verified) log(`Verified by the builder: ${impl.verified}`);

if (reviewer === 'none') {
  log('Review skipped: review is "none"');
} else {
  phase('Review');
  enterStage('review');
  const reviewed = await runReview(impl.tests);
  if (reviewed.stop) return reviewed.stop;
}

phase('Doc check');
enterStage('doc-check');
const scan = await agent(scanPrompt + notes(), { label: 'scan-repo', model: 'haiku', effort: 'low', schema: SCAN_SCHEMA, phase: 'Doc check' });
if (!scan) return stop('failed', 'doc-check', 'the scout died or was skipped');

if (scan.docFiles.length === 0) {
  log(`Doc check skipped: the branch changes no doc or skill file${scan.deletedDocFiles.length > 0 ? ' that still exists' : ''}`);
} else if (!scan.deslopSkillDir || !scan.coldReadSkillDir) {
  return stop('blocked', 'doc-check', 'the branch changes doc files, but the scout found no deslop or cold-read skill to check them with');
} else {
  log(`Doc check: ${scan.docFiles.length} doc file(s)`);
  const checked = await runDocCheck(scan);
  if (checked.stop) return checked.stop;
  outcome.docCheck = checked.docCheck;
  log(`Doc check done: ${outcome.docCheck.differencesFixed.length} difference(s) fixed`);
}
const hasDocs = scan.docFiles.length > 0 || scan.deletedDocFiles.length > 0;

phase('Open PR');
enterStage('open-pr');
const checksSpec =
  scan.checkLines && hasDocs
    ? `The branch changes doc or skill files. Write the template's Checks section with these lines. ${tickRule(scan)}`
    : `Write the Checks section as the template says for a branch that ${hasDocs ? 'changes doc files' : 'changes no doc or skill file'}.`;
const verifySpec = scan.verifySkill
  ? 'Leave the Verification section as the template gives it, markers and all: the publish step puts the verify report there.'
  : 'The repo has no verify skill: write the Verification section, when the template has one, as the template says for that case.';
const reviewSpec =
  outcome.acceptedRisks.length + outcome.answeredFindings.length > 0
    ? `\n\nUnder Description, after the summary, list each review finding the run accepted or answered without a change, each in one line with why it doesn't matter or why it stands:\n${JSON.stringify({ accepted: outcome.acceptedRisks, answered: outcome.answeredFindings }, null, 2)}`
    : '';
const visionSpec = scan.hasVision
  ? ''
  : `\n\nUnder Description, after the summary, add the line "No vision section: AGENTS.md on ${base} has none, so no stage checked the change against a vision."`;
const pr = await agent(
  `Publish the feature branch in the worktree at ${worktree} as a PR against ${base}. Run each \`gh\` and \`bun x\` command from inside the worktree (\`cd ${worktree} && ...\`), so it resolves the worktree's repo and not the folder your shell starts in.

1. Bring the branch up to date: \`git -C ${worktree} fetch origin\`, then \`git -C ${worktree} rebase origin/${base}\`. When the rebase hits conflicts, resolve them faithfully to both sides' intent, reinstall dependencies in the worktree when their manifests changed, and return resolvedConflicts=true. Otherwise return resolvedConflicts=false.
2. Push with \`git -C ${worktree} push -u origin ${branch}\`, adding \`--force-with-lease\` only when the rebase rewrote commits that were already pushed.
3. ${
    prNumber
      ? `Update the existing PR #${prNumber}: refresh its body with \`cd ${worktree} && ${prCommand(scan, 'edit')} ${prNumber}\` and mark it ready with \`gh pr ready ${prNumber}\`.`
      : `Open the PR with \`cd ${worktree} && ${prCommand(scan, 'create')} --base ${base} --head ${branch}\`.`
  } Return its URL and number.${
    scan.hasChexPR ? ' When chex refuses the title or the body, it prints every error and changes nothing: fix each one, then run the command again.' : ''
  }

Write the PR body from the repo's PR template and the branch's final diff (\`git -C ${worktree} diff origin/${base}...HEAD\`)${issue ? `, starting with \`Closes #${issue}\`` : ''}. Hold the body in a file made with \`mktemp\`, and pass it with \`--body-file\`: another run can write a fixed path such as \`/tmp/body.md\` at the same time.

${checksSpec}

${verifySpec}${reviewSpec}${visionSpec}

For orientation only, the builder summarized the work as: ${impl.summary}${notes()}`,
  { label: prNumber ? 'ready-pr' : 'open-pr', model: 'sonnet', schema: PR_SCHEMA, phase: 'Open PR' },
);
if (!pr) return stop('failed', 'open-pr', 'the PR agent died or was skipped');
if (pr.resolvedConflicts) outcome.rebaseConflicts = true;
log(`${prNumber ? 'PR readied' : 'PR opened'}: ${pr.url}`);

// Every later gh call names the PR's repo, since an agent's shell can start in another repo's checkout.
const prRepoMatch = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/\d+/.exec(pr.url || '');
if (!prRepoMatch) return stop('blocked', 'open-pr', `PR URL ${JSON.stringify(pr.url)} does not name a GitHub repo`, { pr: pr.url });
const prRepo = prRepoMatch[1];

/** Publishes the verify report. A failed publish never stops the run: the caller can publish by hand. */
async function publishReport(label, phaseTitle) {
  const published = await agent(
    `Publish the verify report for PR #${pr.number} in ${prRepo}, from the worktree at ${scan.worktreePath}. Load the repo's verify skill at ${scan.verifySkill}, and publish the report as that skill says. The agent that built the change has verified it and recorded the verdicts, so publish what is recorded, an empty report included.

When the skill marks a recorded verdict stale, such as after a rebase rewrote the commits, check again only those features as the skill says, record their verdicts, then publish. Verify nothing else, and commit and push nothing. Run each command from inside the worktree, and pass \`-R ${prRepo}\` to every \`gh\` command. Never print a token or a secret.

Return ok=true once the report is published. Return ok=false, with what stopped you in reason, only when the skill's publish command fails, or when you can't check a stale verdict again.${notes()}`,
    { label, model: 'sonnet', schema: PUBLISH_SCHEMA, phase: phaseTitle },
  );
  recordPublish(published, 'the publish agent');
}

/** Records the latest publish of the verify report, whoever made it. */
function recordPublish(published, who) {
  if (published && published.ok) {
    outcome.verifyPublish = { ok: true };
    log(`Verify report published to ${pr.url}`);
    return;
  }
  const reason = published ? published.reason || `${who} gave no reason` : `${who} died or was skipped`;
  outcome.verifyPublish = { ok: false, reason };
  log(`Verify report not published (${reason}); carrying on to CI`);
}

/** Sets the PR body's Checks lines from git, after a later push. Returns `{ stop }` or `{}`. */
async function retick(label) {
  const ticked = await agent(
    `Update the Checks lines of PR #${pr.number} in ${prRepo}. Pass \`-R ${prRepo}\` to every \`gh\` command. Read the live body with \`gh pr view ${pr.number} -R ${prRepo} --json body -q .body\`, and change only its Checks section. ${tickRule(scan)}
Replace the existing Deslop and Cold read lines in place, and add a line the rule gives that the body lacks. Leave every other line as it is, the published verify report included. Hold the body in a file made with \`mktemp\`, and write it from inside the worktree, with \`cd ${worktree} && ${prCommand(scan, 'edit')} ${pr.number} -R ${prRepo} --body-file <file>\`.${notes()}`,
    { label, model: 'haiku', effort: 'low', schema: TICK_SCHEMA, phase: 'Watch CI' },
  );
  if (!ticked) return { stop: stop('failed', 'watch-ci', 'the retick agent died or was skipped', { pr: pr.url }) };
  if (!ticked.ticked) return { stop: stop('blocked', 'watch-ci', ticked.reason || 'the retick agent gave no reason', { pr: pr.url }) };
  return {};
}

// The report needs an open PR, so it is published here, before the first CI watch.
if (scan.verifySkill) await publishReport('publish-verify', 'Open PR');

const verifyRules = scan.verifySkill
  ? `

The repo has a verify skill at ${scan.verifySkill}. ${RECHECK_RULE} After your push, publish the verify report again as the skill says. When a failing check comes from the repo's verify setup, read the skill, verify what the check names, and publish the report as the skill says; push nothing unless code changed. Return verifyPublish for your last publish.`
  : '';
const deslopRule = scan.deslopSkillDir
  ? ` Deslop only the lines you changed in them, yourself, as "Text you wrote" in ${scan.deslopSkillDir}/SKILL.md says, before you commit them.`
  : '';
const docRules = `

The doc rule decides which files count as doc or skill files: ${scan.docRule}. When your commits change one, run no cold read: the PR had its one cold read.${deslopRule} Return docsChanged=true when your commits change or delete a doc or skill file.`;
// The CI fix budget counts fixes across every watch in the run.
let ciFixes = 0;
let ciWatches = 0;

/** Watches CI until it is green, sending the fixer when it is red. Returns a stop result, or null once green. */
async function watchCI() {
  phase('Watch CI');
  enterStage('watch-ci');
  for (;;) {
    ciWatches += 1;
    const ci = await agent(
      `Watch CI for PR #${pr.number} in ${prRepo} until every check completes. Pass \`-R ${prRepo}\` to every \`gh\` command: your shell may start in another repo's folder.

  1. Run \`gh pr checks ${pr.number} -R ${prRepo} --watch --interval 60\`, with a 600000 ms timeout on the command. When it times out with checks still pending, run it again, until it exits on its own.
  2. When it reports no checks at all: when \`${worktree}/.github/workflows\` holds no workflow file, the repo has no CI, so return conclusion=green. Otherwise run \`gh pr view ${pr.number} -R ${prRepo} --json mergeable\`. When it is CONFLICTING, return conclusion=red with one failure whose check is "merge-conflict". Otherwise the checks haven't started: wait for them with \`for i in $(seq 20); do [ -n "$(gh pr checks ${pr.number} -R ${prRepo} 2>/dev/null)" ] && break; sleep 30; done\`, which stops once any check is listed, pending or not, then go back to step 1. When the loop ends with still no checks, return conclusion=no-checks.
  3. When every check has completed and passed, return conclusion=green with no failures. When any failed, read its log (\`gh run view <run-id> -R ${prRepo} --log-failed\`, with the run IDs from \`gh run list -R ${prRepo} --branch ${branch}\`), and return one failure per failing check, with the decisive log lines. Fix nothing.${notes()}`,
      { label: `watch-ci-${ciWatches}`, model: 'haiku', effort: 'low', schema: CI_SCHEMA, phase: 'Watch CI' },
    );
    if (!ci) return stop('failed', 'watch-ci', 'the CI watcher died or was skipped', { pr: pr.url });
    if (ci.conclusion === 'green') return null;
    if (ci.conclusion === 'no-checks') return stop('blocked', 'watch-ci', 'no CI check started for the PR within 10 minutes', { pr: pr.url });
    if (ciFixes >= MAX_CI_FIXES) {
      return stop('ci-failed', 'watch-ci', `CI still red after ${MAX_CI_FIXES} fixes`, { pr: pr.url, failures: ci.failures });
    }

    log(`CI red (${ci.failures.map((f) => f.check).join(', ')}): sending the fixer, fix ${ciFixes + 1} of ${MAX_CI_FIXES}`);
    const fix = await runBuilder(
      `CI is failing on PR #${pr.number} in ${prRepo} (branch ${branch}, worktree at ${worktree}). Pass \`-R ${prRepo}\` to every \`gh\` command, such as \`gh run view <run-id> -R ${prRepo} --log-failed\`: your shell may start in another repo's folder. Find the cause of each failure below and fix it, reproducing it locally first where you can:
  ${REPO_RULES}
  ${JSON.stringify(ci.failures, null, 2)}

  When a failure's check is "merge-conflict", the branch has fallen behind ${base}: run \`git -C ${worktree} fetch origin\`, rebase onto origin/${base}, resolve conflicts faithfully to both sides' intent, reinstall dependencies in the worktree when their manifests changed, and push with \`--force-with-lease\`, which is allowed for this case only. Return resolvedConflicts=true when you resolved conflicts by hand.

  For every other failure, commit the fixes and push to the branch without force. When the only fix you find would work against the repo's vision, push nothing for it: return status=blocked with the conflict, quoting the vision's line.${verifyRules}${docRules}${notes()}`,
      { label: `fix-ci-${ciFixes + 1}`, schema: CI_FIX_SCHEMA, phase: 'Watch CI' },
    );
    if (!fix) return stop('failed', 'watch-ci', 'the CI fixer died or was skipped', { pr: pr.url, failures: ci.failures });
    if (fix.status === 'blocked') return stop('blocked', 'watch-ci', fix.blockedReason, { pr: pr.url, failures: ci.failures });
    ciFixes += 1;
    log(`CI fix ${ciFixes}: ${fix.summary}`);
    if (fix.resolvedConflicts) outcome.rebaseConflicts = true;
    if (scan.verifySkill) {
      recordPublish(fix.verifyPublish || { ok: false, reason: 'the CI fixer did not say whether it published the report' }, 'the CI fixer');
    }
    const rebased = ci.failures.some((f) => f.check === 'merge-conflict');
    if (scan.checkLines && scan.deslopSkillDir && (fix.docsChanged || (rebased && hasDocs))) {
      const reticked = await retick(`retick-${ciFixes}`);
      if (reticked.stop) return reticked.stop;
    }
  }

}

for (let round = 1; ; round++) {
  const red = await watchCI();
  if (red) return red;
  if (round > MAX_BOT_ROUNDS) break;
  const answered = await answerBots(round);
  if (answered.stop) return answered.stop;
  if (!answered.pushed) break;
}

/**
 * Collects the open review threads that bots left on the PR, and sends the
 * builder model to answer each as the finding itself asks. Asks no bot to
 * review again: a bot that reviews each push on its own is picked up next round.
 */
async function answerBots(round) {
  phase('Bot review');
  enterStage('bot-review');
  const collected = await agent(
    `List the open review threads that bots left on PR #${pr.number} in ${prRepo}. Pass \`-R ${prRepo}\` to every \`gh\` command that takes it: your shell may start in another repo's folder. Change nothing on the PR.

1. Fetch the threads with \`gh api graphql\`: \`repository(owner, name) { pullRequest(number: ${pr.number}) { reviewThreads(first: 100) { nodes { id isResolved comments(first: 50) { nodes { databaseId body path line author { __typename login } } } } } } }\`.
2. Keep a thread when it is not resolved, its first comment's author has \`__typename\` \`Bot\`, and every later comment is from a bot too. A thread a person or an agent replied to is answered.
3. Leave out bots that only report status, such as \`github-actions\`, \`dependabot\`, \`renovate\`, and preview or deploy bots.

Return one finding per kept thread, with the first comment's body in full, or an empty list.${notes()}`,
    { label: `bot-collect-${round}`, model: 'haiku', effort: 'low', schema: BOT_FINDINGS_SCHEMA, phase: 'Bot review' },
  );
  if (!collected) return { stop: stop('failed', 'bot-review', 'the bot finding collector died or was skipped', { pr: pr.url }) };
  if (collected.findings.length === 0) {
    log('Bot review: no open bot findings');
    outcome.botUnanswered = [];
    return { pushed: false };
  }
  log(`Bot review ${round} of ${MAX_BOT_ROUNDS}: ${collected.findings.length} open bot finding(s), sending the builder`);
  const fix = await runBuilder(
    `Review bots left findings on PR #${pr.number} in ${prRepo} (branch ${branch}, worktree at ${worktree}). Pass \`-R ${prRepo}\` to every \`gh\` command that takes it: your shell may start in another repo's folder. Answer every one of them:
${REPO_RULES}
${JSON.stringify(collected.findings, null, 2)}

For each finding:
1. Check it against the current code in the worktree. A bot can be wrong or out of date.
2. When it holds, run the risk test in the \`engineering-principles\` skill. When it matters, fix it, and fix the same fault wherever else the PR's diff has it (\`git -C ${worktree} diff origin/${base}...HEAD\`). Otherwise, change no code for it.
3. Reply in its thread with \`gh api -X POST repos/${prRepo}/pulls/${pr.number}/comments/<commentId>/replies -f body=...\`. Answer as the finding asks: when it names the words to reply with, such as \`fixed\` or \`not-a-defect\`, start the reply with that word and a colon, and give any reason it asks for. When the finding is real and you leave it, use the word for an accepted risk, such as \`accepted-risk\`, and never put the work off. Otherwise start the reply with \`**Claude:**\`. Say what you fixed, or why the finding doesn't hold or doesn't matter.

Ask no bot to review again: post no review command, mention or label for it. Commit the fixes in one commit and push to the branch without force. Return pushed=true when you pushed, and list each finding you could not answer in unanswered.${verifyRules}${docRules}${notes()}`,
    { label: `bot-fix-${round}`, schema: BOT_FIX_SCHEMA, phase: 'Bot review' },
  );
  if (!fix) return { stop: stop('failed', 'bot-review', 'the bot finding fixer died or was skipped', { pr: pr.url, botFindings: collected.findings }) };
  if (fix.status === 'blocked') return { stop: stop('blocked', 'bot-review', fix.blockedReason, { pr: pr.url, botFindings: collected.findings }) };
  log(`Bot review ${round}: ${fix.summary}`);
  outcome.botUnanswered = fix.unanswered || [];
  if (scan.verifySkill && fix.pushed) {
    recordPublish(fix.verifyPublish || { ok: false, reason: 'the bot finding fixer did not say whether it published the report' }, 'the bot finding fixer');
  }
  if (fix.pushed && scan.checkLines && scan.deslopSkillDir && fix.docsChanged) {
    const reticked = await retick(`retick-bot-${round}`);
    if (reticked.stop) return { stop: reticked.stop };
  }
  return { pushed: Boolean(fix.pushed) };
}

return {
  status: 'ready',
  pr: pr.url,
  branch,
  worktree,
  summary: impl.summary,
  ...outcome,
};
