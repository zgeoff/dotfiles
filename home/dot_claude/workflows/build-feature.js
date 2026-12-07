export const meta = {
  name: 'build-feature',
  description:
    'Implement an agreed feature plan: the builder model (sonnet by default) builds on a worktree branch, Codex or Opus reviews the diff when asked, one fresh agent cold-reads the changed docs and one more fixes and deslops them, a PR opens once clean, the repo verify steps publish their report, haiku watches CI, with bounded fix loops at each gate',
  whenToUse:
    'After a feature plan has been agreed interactively. Load the build-feature skill first; it documents the args. Pass args: { plan: string, branch: string, base?: string, issue?: number, prNumber?: number, verifyCommands?: string[], review?: "none" | "codex" | "opus", builderModel?: "haiku" | "sonnet" | "opus" | "fable", resumeNotes?: string, resumeFrom?: "implement" | "review" | "doc-check" | "open-pr" | "watch-ci" | "verify" }. A run cannot pause for conversation, so bake every decision into the plan. Returns the PR URL on success, or a failure report with the branch left in place.',
  phases: [
    {
      title: 'Implement',
      detail: 'the builder model (sonnet unless builderModel names another) implements the plan in a worktree',
    },
    {
      title: 'Review',
      detail:
        'Skipped when review is "none"; otherwise haiku gets a Codex review (Opus fallback) of the diff and the builder model fixes blocking findings (max 2 rounds)',
    },
    {
      title: 'Doc check',
      detail:
        'Skipped when the branch changes no doc or skill file; otherwise haiku scouts the branch, one fresh sonnet agent cold-reads every changed doc once while another writes the intended answers from the plan and the diff, and a third compares them, fixes what the read found, deslops, runs the docs checks and commits',
      model: 'sonnet',
    },
    {
      title: 'Open PR',
      detail: 'sonnet rebases onto the base branch, pushes, opens (or readies) the PR, and ticks the Deslop and Cold read lines',
      model: 'sonnet',
    },
    {
      title: 'Verify',
      detail:
        'Skipped when the repo has no verify skill; otherwise sonnet runs its verify steps and publishes the report to the PR, and after a later fix rechecks only the features the fix touches',
      model: 'sonnet',
    },
    {
      title: 'Watch CI',
      detail: 'haiku watches checks and reticks the PR body; the builder model fixes red CI (max 2 rounds)',
      model: 'haiku',
    },
  ],
};

const MAX_FIX_ROUNDS = 2;
// A Codex review takes 3 to 9 minutes; past this, fall back to Opus.
const CODEX_TIMEOUT_SECONDS = 900;
// One cold reader and one fixer read every changed doc file; past this many
// files their context grows too large, so the run stops before the doc check.
const MAX_DOC_FILES = 20;
// The stages a resume can start its notes from, in the order the run reaches them.
const STAGES = ['implement', 'review', 'doc-check', 'open-pr', 'watch-ci', 'verify'];

const parsedArgs = typeof args === 'string' ? JSON.parse(args) : args;

if (!parsedArgs || !parsedArgs.plan || !parsedArgs.branch) {
  throw new Error(
    'build-feature requires args: { plan: string, branch: string, base?: string, issue?: number, prNumber?: number, verifyCommands?: string[], review?: "none" | "codex" | "opus", builderModel?: "haiku" | "sonnet" | "opus" | "fable", resumeNotes?: string, resumeFrom?: string }',
  );
}

const { plan, branch, issue, prNumber, verifyCommands, resumeNotes, resumeFrom } = parsedArgs;
const base = parsedArgs.base || 'main';
const reviewer = parsedArgs.review || 'none';
// The model that writes code: the implement agent, the review fixer and the CI fixer.
const BUILDER_MODELS = ['haiku', 'sonnet', 'opus', 'fable'];
const builderModel = parsedArgs.builderModel === undefined ? 'sonnet' : parsedArgs.builderModel;

if (!BUILDER_MODELS.includes(builderModel)) {
  throw new Error(`build-feature: builderModel must be one of ${BUILDER_MODELS.join(', ')}, got ${JSON.stringify(builderModel)}`);
}

if (reviewer !== 'none' && reviewer !== 'codex' && reviewer !== 'opus') {
  throw new Error(`build-feature: review must be "none", "codex" or "opus", got ${JSON.stringify(reviewer)}`);
}

if (resumeNotes && !resumeFrom) throw new Error(`build-feature: resumeNotes needs resumeFrom, one of ${STAGES.join(', ')}`);
if (resumeFrom && !STAGES.includes(resumeFrom)) {
  throw new Error(`build-feature: resumeFrom must be one of ${STAGES.join(', ')}, got ${JSON.stringify(resumeFrom)}`);
}

const worktree = `.worktrees/${branch}`;
// The implement stage writes the plan here once. Every later prompt names the
// file and never pastes the plan, so a resume replays each finished stage.
const planFile = `${worktree}/.build-feature/plan.md`;

/**
 * The resume notes join the prompts from the first agent of the `resumeFrom`
 * stage on, or of the first later stage when the run skips that one. A stage
 * the run revisits, such as CI after verify, keeps them, so the latch only
 * ever turns on. Every prompt before it stays byte-identical to the first
 * run's, and the Workflow tool replays those agents.
 */
let notesOn = false;
function enterStage(stage) {
  if (resumeFrom && STAGES.indexOf(stage) >= STAGES.indexOf(resumeFrom)) notesOn = true;
}
function notes() {
  return notesOn && resumeNotes ? `\n\nNotes from the caller for this resumed run, which come after the plan and override it where they differ:\n\n${resumeNotes}` : '';
}

/**
 * Ground rules every agent that touches the repo must follow. Prepended to
 * each mutating prompt so fixer agents in later phases inherit the same
 * constraints as the implementer. Repo-specific setup comes from the repo's
 * own AGENTS.md and CLAUDE.md, never from this script.
 */
const REPO_RULES = `
Ground rules for working in this repo:
- Read AGENTS.md at the repo root (and any agent docs it points to) before writing code, and load the skills it names as required reading for this kind of work. Its rules are binding.
- Set the worktree up the way the repo's docs say: install its dependencies inside the worktree, and start any services its tests need.
- NEVER bypass git hooks (no --no-verify, no editing hook files). If a hook fails, fix the cause and re-commit.
`;

const IMPLEMENT_SCHEMA = {
  type: 'object',
  required: ['status', 'summary', 'commits'],
  properties: {
    status: { enum: ['done', 'blocked'] },
    summary: {
      type: 'string',
      description: 'What was built, at PR-description altitude',
    },
    commits: {
      type: 'array',
      items: { type: 'string' },
      description: 'Commit subjects created',
    },
    blockedReason: {
      type: 'string',
      description: 'Only when status=blocked: what stopped progress and what is needed',
    },
  },
};

const FINDING = {
  type: 'object',
  required: ['file', 'severity', 'summary'],
  properties: {
    file: { type: 'string' },
    line: { type: 'integer' },
    severity: { enum: ['blocking', 'minor'] },
    summary: { type: 'string' },
    suggestedFix: { type: 'string' },
  },
};

const REVIEW_SCHEMA = {
  type: 'object',
  required: ['findings'],
  properties: {
    findings: { type: 'array', items: FINDING },
  },
};

const CODEX_REVIEW_SCHEMA = {
  type: 'object',
  required: ['ran', 'findings'],
  properties: {
    ran: {
      type: 'boolean',
      description: 'False when codex is missing, exits non-zero, times out, or returns no review',
    },
    failureReason: { type: 'string', description: 'Only when ran=false' },
    findings: { type: 'array', items: FINDING },
  },
};

const FIX_SCHEMA = {
  type: 'object',
  required: ['status', 'summary'],
  properties: {
    status: { enum: ['done', 'blocked'] },
    summary: { type: 'string' },
    blockedReason: { type: 'string' },
    resolvedConflicts: {
      type: 'boolean',
      description: 'True when the fix involved resolving merge/rebase conflicts by hand',
    },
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
      description: `True when the rebase onto origin/${base} hit conflicts that were resolved by hand`,
    },
    deslopCommit: {
      type: 'string',
      description: 'Only when the body ticks a Deslop line: the short hash it names',
    },
    coldReadCommit: {
      type: 'string',
      description: 'Only when the body ticks a Cold read line: the short hash it names',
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
  required: [
    'worktreePath',
    'head',
    'docRule',
    'docFiles',
    'deslopSkillDir',
    'coldReadSkillDir',
    'checkLines',
    'verifySkill',
  ],
  properties: {
    worktreePath: { type: 'string', description: 'Absolute path of the worktree' },
    head: { type: 'string', description: 'Short hash of the worktree HEAD' },
    docRule: {
      type: 'string',
      description: 'The rule that decides which files count as docs, such as the pathspecs, and where the repo states it',
    },
    docFiles: { type: 'array', items: DOC_FILE },
    deletedDocFiles: {
      type: 'array',
      items: { type: 'string' },
      description: 'Each doc or skill file, by the same rule, that the branch deletes',
    },
    deslopSkillDir: { type: 'string', description: 'Absolute folder of the deslop SKILL.md; empty when none' },
    coldReadSkillDir: { type: 'string', description: 'Absolute folder of the cold-read SKILL.md; empty when none' },
    rulesFiles: {
      type: 'array',
      items: { type: 'string' },
      description: 'Absolute path of each rules file a cold reader gets',
    },
    checkLines: {
      type: 'boolean',
      description: 'True when the PR template has the "- [x] Deslop (<sha>)" and "- [x] Cold read (<sha>)" lines',
    },
    verifySkill: {
      type: 'string',
      description: 'Absolute path of the repo verify SKILL.md; empty when the repo has no verify skill',
    },
  },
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
  required: ['files', 'readHead', 'head', 'committed'],
  properties: {
    files: {
      type: 'array',
      items: {
        type: 'object',
        required: ['path', 'clean', 'differences'],
        properties: {
          path: { type: 'string', description: 'Absolute path of the doc file' },
          clean: {
            type: 'boolean',
            description: 'True when every answer for this file matched yours and the reader found no contradiction in it',
          },
          differences: {
            type: 'array',
            items: { type: 'string' },
            description: 'Each answer that differed, or contradiction found, with the fix you made',
          },
        },
      },
    },
    openItems: {
      type: 'array',
      items: { type: 'string' },
      description: 'Each question for the user, rule you added, check you skipped, failure in another file, or fix that belongs in a file outside the list',
    },
    readHead: { type: 'string', description: 'Short hash of HEAD before your commit: the commit the cold reader read' },
    head: { type: 'string', description: 'Short hash of HEAD after your commit, or of HEAD when nothing changed' },
    committed: { type: 'boolean' },
    blockedReason: { type: 'string', description: 'Only when a hook failed and you could not fix its cause' },
  },
};

const COMMIT_SCHEMA = {
  type: 'object',
  required: ['committed', 'head'],
  properties: {
    committed: { type: 'boolean' },
    head: { type: 'string', description: 'Short hash of HEAD after the commit, or of HEAD when nothing changed' },
    blockedReason: { type: 'string', description: 'Only when a hook failed and you could not fix its cause' },
  },
};

const RETICK_SCHEMA = {
  type: 'object',
  required: ['deslopCommit', 'coldReadCommit'],
  properties: {
    deslopCommit: { type: 'string' },
    coldReadCommit: { type: 'string' },
  },
};

const DOC_FILES_CHANGED = {
  type: 'array',
  items: { type: 'string' },
  description: 'Each doc or skill file, by the doc rule in the prompt, that your commits changed, as an absolute path',
};

const CI_FIX_SCHEMA = {
  ...FIX_SCHEMA,
  properties: { ...FIX_SCHEMA.properties, docFilesChanged: DOC_FILES_CHANGED },
};

const VERIFY_SCHEMA = {
  type: 'object',
  required: ['status', 'unverified', 'verdicts', 'head'],
  properties: {
    status: {
      enum: ['published', 'blocked'],
      description: 'published once the report is in the PR description',
    },
    unverified: {
      type: 'array',
      items: {
        type: 'object',
        required: ['feature', 'reason'],
        properties: { feature: { type: 'string' }, reason: { type: 'string' } },
      },
      description: 'Each changed feature with no current verdict, with the end state you expected and what you got',
    },
    verdicts: {
      type: 'array',
      items: {
        type: 'object',
        required: ['feature', 'verdict'],
        properties: { feature: { type: 'string' }, verdict: { type: 'string', description: 'As the report names it, such as verified' } },
      },
      description: 'Each feature in the published report, with its verdict',
    },
    head: { type: 'string', description: 'Short hash of the HEAD the report was published at' },
    docFilesChanged: DOC_FILES_CHANGED,
    blockedReason: { type: 'string' },
  },
};

const VERIFY_RUN_SCHEMA = {
  type: 'object',
  required: ['verdicts', 'unmatched', 'skipped', 'remaining'],
  properties: {
    batch: {
      type: 'array',
      items: { type: 'string' },
      description: 'Only the first agent returns it: the features you took to run, the first ones of the list',
    },
    remaining: {
      type: 'array',
      items: { type: 'string' },
      description: 'Only the first agent fills it: the changed features without a current verdict that you did not take, in order. Empty when you took them all, and for every later agent',
    },
    verdicts: {
      type: 'array',
      items: {
        type: 'object',
        required: ['feature', 'verdict'],
        properties: { feature: { type: 'string' }, verdict: { type: 'string', description: 'done, for a feature whose end state matched' } },
      },
      description: 'Each feature you recorded a verdict for',
    },
    unmatched: {
      type: 'array',
      items: {
        type: 'object',
        required: ['feature', 'reason'],
        properties: { feature: { type: 'string' }, reason: { type: 'string', description: 'The end state you expected and what you got' } },
      },
      description: 'Each feature that ran and did not match',
    },
    skipped: {
      type: 'array',
      items: {
        type: 'object',
        required: ['feature', 'command', 'errorCode'],
        properties: {
          feature: { type: 'string' },
          command: { type: 'string', minLength: 1, description: 'The command that failed' },
          errorCode: { type: 'string', minLength: 1, description: 'The failure\'s error.code' },
        },
      },
      description: 'Each feature you skipped, and only for a failure that stopped it',
    },
    docFilesChanged: DOC_FILES_CHANGED,
    status: { enum: ['published', 'blocked'], description: 'Only when you published: published once the report is in the PR description' },
    head: { type: 'string', description: 'Short hash of the HEAD the report was run or published at' },
    reportVerdicts: {
      type: 'array',
      items: {
        type: 'object',
        required: ['feature', 'verdict'],
        properties: { feature: { type: 'string' }, verdict: { type: 'string', description: 'As the report names it' } },
      },
      description: 'Only when you published: each feature in the published report, with its verdict',
    },
    unverified: {
      type: 'array',
      items: { type: 'string' },
      description: 'Only when you published: each changed feature the report command still marks as having no current verdict, after you published',
    },
    blockedReason: { type: 'string' },
  },
};

const CI_SCHEMA = {
  type: 'object',
  required: ['conclusion', 'failures'],
  properties: {
    conclusion: { enum: ['green', 'red'] },
    failures: {
      type: 'array',
      items: {
        type: 'object',
        required: ['check', 'summary'],
        properties: {
          check: { type: 'string' },
          summary: { type: 'string' },
          logExcerpt: {
            type: 'string',
            description: 'The decisive lines from the failing log',
          },
        },
      },
    },
  },
};

/**
 * How a fixer handles review findings, in the same words as the delivery
 * brief, so a finding's whole class lands in one round.
 */
const FIX_RULES = `For each finding, re-read the rule it cites (AGENTS.md, a skill it names, or the plan), search the whole PR diff (\`git -C ${worktree} diff origin/${base}...HEAD\`) for other breaks of that rule, and fix all of them. Hold new code, tests included, to every rule. Fix all of it in one round of commits. A round limit is never a reason to skip a fix or to leave a finding in the branch's own code for a follow-up. Change nothing the findings and their rules don't reach.`;

const CLASSIFY = `Classify each finding:
- blocking: correctness bugs, broken or missing tests for new behaviour, deviations from the plan, security problems, AGENTS.md violations that hooks/CI will not catch.
- minor: real but non-blocking improvements. Report them; they will be surfaced to the human reviewer, not fixed here.`;

/**
 * The plan may list verify items. The verify stage runs them after the PR
 * opens, so no review round can satisfy them.
 */
const VERIFY_SCOPE = `The plan's verify items (running journeys, their verdicts, the published report) belong to the verify stage, which runs after the PR opens. A reviewer never raises them as a finding, and a fixer never runs journeys.`;

const opusReviewPrompt = `You are reviewing an unpushed feature branch before it becomes a PR. Repo root is the current directory; the branch lives in the worktree at ${worktree}. Read AGENTS.md first and load the skills it names for code and tests; their conventions are binding, and convention violations that tooling cannot catch are in scope.

Review the full diff (\`git -C ${worktree} diff origin/${base}...HEAD\`) and read surrounding source where the diff alone is ambiguous. The plan this branch implements is in ${planFile}: read it first. ${VERIFY_SCOPE}

${CLASSIFY}
Do not modify any files. No praise, no restating the diff.`;

const codexReviewPrompt = `Get a Codex review of the feature branch in the worktree at ${worktree}, and return its findings. Do not review the code yourself, and do not modify any files.

1. Load the \`second-opinion\` skill, and write the prompt for a review as its "Write the prompt" and "Ask for a reply shape" sections say. First run \`git -C ${worktree} fetch origin\`, so origin/${base} is current. The diff command for the prompt is \`git diff origin/${base}...HEAD\`. The rules to paste come from the repo's AGENTS.md and the skills it names, for the files the diff touches. The plan in ${planFile} says what the change is for: in the prompt, tell Codex to read \`.build-feature/plan.md\` in the worktree, and never paste the plan. ${VERIFY_SCOPE} Put that rule in the prompt. When a previous round's findings are listed at the end, ask Codex to check only those fixes, and to raise no new findings.
2. From inside the worktree, run the Codex command from the skill's commands reference, wrapped in \`timeout ${CODEX_TIMEOUT_SECONDS}\`, with the prompt and reply files in a scratch folder outside the worktree. Run it in the background and wait for it.
3. If \`codex\` is not installed, exits non-zero, hits the timeout, or writes no reply, return ran=false with the reason and an empty findings list. Don't fall back to another model yourself: the workflow does that.
4. Otherwise return ran=true, and map each Codex finding into the findings list, keeping its file and line. Skip the skill's "After the answer" steps: a later stage fixes the findings.

${CLASSIFY}`;

/**
 * One review pass with the configured routing. Codex runs first unless the
 * caller chose Opus; Opus covers any Codex failure. `prior` holds the
 * blocking findings a fixer has since addressed, for re-review rounds.
 */
async function reviewPass(label, prior) {
  const recheck = prior
    ? `\n\nA previous review round found these blocking findings, which a fixer has since addressed with new commits:\n\n${JSON.stringify(prior, null, 2)}\n\nCheck only these listed fixes: verify each is genuinely resolved. Return only the findings that are still open (they stay blocking; genuinely fixed ones are dropped). Raise no new findings.`
    : '';
  if (reviewer === 'codex') {
    const codex = await agent(codexReviewPrompt + recheck + notes(), {
      label: `codex-${label}`,
      model: 'haiku',
      schema: CODEX_REVIEW_SCHEMA,
      phase: 'Review',
    });
    if (codex && codex.ran) return { by: 'codex', findings: codex.findings };
    log(`Codex review unavailable (${codex ? codex.failureReason : 'agent died'}); falling back to Opus`);
  }
  const opus = await agent(opusReviewPrompt + recheck + notes(), {
    label: `opus-${label}`,
    model: 'opus',
    schema: REVIEW_SCHEMA,
    phase: 'Review',
  });
  return opus ? { by: 'opus', findings: opus.findings } : null;
}

function buildReviewFixPrompt(blocking) {
  return `A reviewer found blocking problems on the feature branch in the worktree at ${worktree}. Fix these findings:
${REPO_RULES}
${JSON.stringify(blocking, null, 2)}

${FIX_RULES}

The plan the branch implements, for context, is in ${planFile}. ${VERIFY_SCOPE}

Commit the fixes (hooks must pass). Do not push.${notes()}`;
}

/**
 * The review gate: one review, then a bounded number of fix and re-check
 * rounds. Returns `{ stop }` with the run's result when the run ends here, or
 * `{ summary }` with who reviewed and the minor findings once the branch is clean.
 */
async function runReviewGate() {
  let review = await reviewPass('review', null);
  if (!review)
    return {
      stop: {
        status: 'failed',
        stage: 'review',
        branch,
        worktree,
        reason: 'review agent died or was skipped',
      },
    };
  const reviewedBy = new Set([review.by]);
  const firstReview = review;

  let blocking = review.findings.filter((f) => f.severity === 'blocking');
  for (let round = 1; blocking.length > 0 && round <= MAX_FIX_ROUNDS; round++) {
    log(`Review round ${round}: ${blocking.length} blocking finding(s), dispatching fixer`);
    const fix = await agent(buildReviewFixPrompt(blocking), {
      label: `fix-review-${round}`,
      model: builderModel,
      schema: FIX_SCHEMA,
      phase: 'Review',
    });
    if (!fix || fix.status === 'blocked') {
      return {
        stop: {
          status: 'blocked',
          stage: 'review-fix',
          branch,
          worktree,
          reason: fix ? fix.blockedReason : 'fixer agent died or was skipped',
          outstandingFindings: blocking,
        },
      };
    }
    review = await reviewPass(`re-review-${round}`, blocking);
    if (!review)
      return {
        stop: {
          status: 'failed',
          stage: 'review',
          branch,
          worktree,
          reason: 're-review agent died or was skipped',
        },
      };
    reviewedBy.add(review.by);
    blocking = review.findings.filter((f) => f.severity === 'blocking');
  }

  // A re-review returns only the still-open listed findings, so the first
  // review's minor findings carry forward into the report.
  const minorFindings = firstReview.findings.filter((f) => f.severity === 'minor');
  if (review !== firstReview) minorFindings.push(...review.findings.filter((f) => f.severity === 'minor'));

  if (blocking.length > 0) {
    return {
      stop: {
        status: 'review-blocked',
        branch,
        worktree,
        reason: `blocking findings remain after ${MAX_FIX_ROUNDS} fix rounds`,
        outstandingFindings: blocking,
        minorFindings,
        reviewedBy: [...reviewedBy],
      },
    };
  }
  log(`Review clean by ${[...reviewedBy].join(' + ')} (${minorFindings.length} minor finding(s) noted)`);
  return { summary: { reviewedBy: [...reviewedBy], minorFindings } };
}

/**
 * Finds what the doc check and the verify stage need, since the script can't
 * read the repo: the changed doc files by the repo's own rule, the skills that
 * check them, the PR template's tick lines, and the verify skill.
 */
const scanPrompt = `Scout the feature branch in the worktree at ${worktree} for two later stages. Change no file.

1. Run \`git -C ${worktree} fetch origin\`, then list the files the branch adds or changes: \`git -C ${worktree} diff --name-only --diff-filter=d origin/${base}...HEAD\`.
2. Decide which of them count as doc or skill files, by the repo's own rule. Read the rule from the repo: the PR template's Checks section, the repo's docs-writing and project-docs-writing skills, its deslop and cold-read skills, and its docs-check script. When the repo runs the chex docs checks (\`@zgeoff/chex\`, or a \`check:docs\` script), count at least every file the chex pr-body check counts: the pathspecs in the \`if [ "$#" -eq 0 ]\` block of chex's \`src/docs/check-prose.sh\` (each README.md outside .claude/ and .agents/, Markdown under docs/, each results.md, and skill Markdown under .agents/skills/, .claude/skills/, skills/ and sync/skills/). A narrower list fails that check. Return the rule you used as docRule, in a form a later agent can apply to a file list. Return each doc file the branch deletes in deletedDocFiles: chex counts a deletion too (\`git -C ${worktree} diff --name-only --diff-filter=D origin/${base}...HEAD\`). For each other doc file, return its absolute path, whether it is a skill (anything an agent reads to do its work, such as a SKILL.md, a reference, a brief or AGENTS.md) or a doc, and each heading whose section the branch adds or changes (\`git -C ${worktree} diff origin/${base}...HEAD -- <file>\`), or ["the whole file"] for a new file.
3. Find the deslop and cold-read skills: the folder holding each one's SKILL.md, from the worktree's \`.agents/skills/\` or \`.claude/skills/\` first, else from where your agent loads skills, such as \`~/.claude/skills/\`. Return absolute paths, with symlinks resolved, or an empty string when a skill is missing. Collect the rules files the cold-read skill's "Run it" step 2 names, as absolute paths.
4. Return checkLines=true when the repo's PR template (such as \`.github/PULL_REQUEST_TEMPLATE.md\`) holds the lines \`- [x] Deslop (<sha>)\` and \`- [x] Cold read (<sha>)\`, in its text or its comments.
5. Find the repo's verify skill, by its own instructions: AGENTS.md or CLAUDE.md, or a \`.agents/skills/verify/\` or \`.claude/skills/verify/\` folder in the worktree. Return the absolute path of its SKILL.md, or an empty string when the repo has none.
6. Return the absolute path of the worktree, and the short hash of its HEAD.`;

/**
 * Where the commits the PR body ticks stand. `deslop` moves to each later
 * commit that a deslop checked; `coldRead` stays on the commit the cold
 * read read, which chex accepts after later doc commits.
 */
function chooseTicks(readHead, finalHead) {
  return { deslop: finalHead, coldRead: readHead };
}

function moveDeslopTick(ticks, head) {
  return ticks ? { ...ticks, deslop: head } : ticks;
}

function relativeTo(root, path) {
  return path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path;
}

function shortName(path) {
  return path.split('/').filter(Boolean).slice(-2).join('/');
}

// The repo's scripted docs checks, as step 1 of the cold-read skill's "Run it" names them.
const DOCS_CHECKS = `the checks a \`check:docs\` script lists when the repo has one, else \`bun x @zgeoff/chex prose length links readmes skill\``;

function listDocFiles(files) {
  return files.map((f) => `- ${f.path} (a ${f.kind}): ${f.sections.join('; ')}`).join('\n');
}

/**
 * The cold-read skill's own prompt and nothing else, so the reader stays
 * blind: no plan, no notes, no word on what changed. One reader takes every
 * file, each with its own kind.
 */
function coldReaderPrompt(scan, files) {
  const fileLines = files.flatMap((f) => [`The file: ${f.path}`, `It is a: ${f.kind}`]);
  return `Read ${scan.coldReadSkillDir}/references/cold-reader.md and follow it as your instructions.
${fileLines.join('\n')}
The rules: ${scan.rulesFiles.join('\n')}`;
}

/**
 * What each changed doc is meant to tell a reader, written from the plan and
 * the diff by an agent that never sees the cold reader's report. It gets no
 * resume notes either, because a note can quote an earlier report.
 */
function intendedAnswersPrompt(scan, files, answersFile) {
  const wt = scan.worktreePath;
  return `These doc and skill files changed on the feature branch in the worktree at ${wt}. The plan is in ${planFile}, and \`git -C ${wt} diff origin/${base}...HEAD -- <file>\` shows each change. Each line names the sections the branch adds or changes:
${listDocFiles(files)}

Write your answers in ${answersFile}, as steps 3 and 4 of "Run it" in ${scan.coldReadSkillDir}/SKILL.md say: answer each question in ${scan.coldReadSkillDir}/references/cold-reader.md#the-questions for each file's kind, with what the file is meant to tell a reader, from the plan and the diff. Write "doesn't apply" where that skill says to. Edit no other file, and commit nothing. Return written=true only when the file holds an answer to each question for each file.`;
}

/**
 * The doc check: one blind cold read of every changed doc file, while a second
 * agent writes the intended answers, then one agent that compares the two, fixes what the read
 * found, deslops the changed and redrafted sections, runs the scripted docs
 * checks and commits. `push` adds a push, for a doc that a later commit adds.
 * Returns `{ stop }` or `{ docCheck }`.
 */
async function runDocCheck(scan, tag = '', push = false) {
  const files = scan.docFiles;
  const stop = (reason) => ({ stop: { status: 'failed', stage: 'doc-check', branch, worktree, reason } });
  const allPaths = files.map((f) => f.path);

  const wt = scan.worktreePath;
  const answersFile = `${wt}/.build-feature/${tag}cold-answers.md`;
  const readerPrompt = coldReaderPrompt(scan, files);
  const readerOpts = { model: 'sonnet', agentType: 'general-purpose', phase: 'Doc check' };
  // The intended answers are written while the reader reads, so no report exists yet to lean on.
  const [firstReport, answered] = await Promise.all([
    agent(readerPrompt, { ...readerOpts, label: `${tag}cold-read` }),
    agent(intendedAnswersPrompt(scan, files, answersFile), { ...readerOpts, label: `${tag}cold-answers`, schema: ANSWERS_SCHEMA }),
  ]);
  // A read with no report doesn't count, so a fresh reader gets one more try.
  let report = firstReport;
  if (report === null) report = await agent(readerPrompt, { ...readerOpts, label: `${tag}cold-read-retry` });
  // A read that never finished leaves no tick to stand on.
  if (report === null) return stop('the cold read: no cold reader returned a report');
  if (answered?.written !== true) return stop('the cold read: no agent wrote the intended answers');

  const pushStep = push ? ` Then push with \`git -C ${wt} push\`, without force.` : '';
  const pass = await agent(
    `You wrote these doc and skill files on the feature branch in the worktree at ${wt}, for the plan in ${planFile}. Each line names the sections the branch adds or changes:
${listDocFiles(files)}

A cold reader with none of your context has read them, and its report is at the end of this prompt. Work through these steps in order, and edit no file outside the list.

1. Read the intended answers in ${answersFile}. Another agent wrote them from the plan and the diff before the report existed, so they are blind to it. Leave that file as it is. When it is missing, or holds no answer for a listed file, stop: return blockedReason naming the file, and edit nothing.
2. Act on the report as "Act on it" in that SKILL.md says: compare each answer with yours, fix the file for each finding, and redraft each section a fix lands in. Close every question yourself where that skill says to. Write into openItems each question only the user can answer, and each fix that belongs in a file outside the list, with the text you would write.
3. Deslop, as ${scan.deslopSkillDir}/SKILL.md says, the sections each line above names and each section you redrafted. Do it yourself, in one pass, and spawn no subagent: this pass is the fresh deslop of the implementer's text. Then reread your own edits, as the "Text you wrote" section of that skill says: revert any change that changes a fact, breaks a format, cuts a rule's reason, or renames a term a check or script depends on.
4. From the worktree root, run the repo's scripted docs checks: ${DOCS_CHECKS}. Fix each failure in the listed files. When a check can't run, or fails in another file, write that into openItems.
5. Write down \`git -C ${wt} rev-parse --short HEAD\` as readHead: the cold reader read that commit. Then commit your changes to the listed files, and to no other file, with the message \`docs: fix what the cold read found and deslop the changed docs\`. Make no commit when nothing changed.${pushStep}
${REPO_RULES}
Return each file with clean=true only when every answer for it matched yours and the reader found no contradiction in it, and the short hash of HEAD after your commit.${notes()}

The cold reader's report:

${report}`,
    { label: `${tag}deslop`, model: 'sonnet', agentType: 'general-purpose', schema: DOC_PASS_SCHEMA, phase: 'Doc check' },
  );
  if (!pass) return stop('the deslop agent died or was skipped');
  if (pass.blockedReason) return stop(pass.blockedReason);
  // A file with no verdict was never compared, so it can't carry the ticks.
  const judged = new Set(pass.files.map((f) => f.path));
  const missed = allPaths.filter((path) => !judged.has(path));
  if (missed.length > 0) return stop(`the deslop agent returned no cold-read result for ${missed.map(shortName).join(', ')}`);

  const stillDiffer = pass.files.flatMap((f) => (f.clean ? [] : f.differences.map((d) => `${shortName(f.path)}: ${d}`)));
  return {
    docCheck: {
      files: allPaths,
      ticks: chooseTicks(pass.readHead, pass.head),
      stillDiffer,
      openItems: pass.openItems || [],
    },
  };
}

/**
 * One fresh agent deslops what later commits changed in docs the doc check
 * already read, runs the prose check, commits and pushes.
 */
async function deslopLaterChanges(scan, files, sinceRef, label) {
  const wt = scan.worktreePath;
  const rels = files.map((f) => relativeTo(wt, f.path)).join(' ');
  return agent(
    `Read ${scan.deslopSkillDir}/SKILL.md and follow it as your instructions.
The text: each file below, in the worktree at ${wt}
${files.map((f) => `- ${f.path} (a ${f.kind})`).join('\n')}
Deslop these sections: in each file, each section changed since commit ${sinceRef} (\`git -C ${wt} diff ${sinceRef} -- <file>\`)

Do it yourself, and spawn no subagent. When you are done, reread your own edits, as the "Text you wrote" section of the skill says: revert any change that changes a fact, breaks a format, cuts a rule's reason, or renames a term a check or script depends on. Then run the prose check from the worktree root, \`cd ${wt} && bun x @zgeoff/chex prose ${rels}\`, and fix each failure in these files. When chex can't run, skip it.

Then commit your changes to these files, and to no other file, with the message \`docs: deslop the later doc changes\`, and push with \`git -C ${wt} push\`, without force. Make no commit when nothing changed.
${REPO_RULES}
Return committed, and the short hash of HEAD afterwards.${notes()}`,
    { label, model: 'sonnet', agentType: 'general-purpose', schema: COMMIT_SCHEMA, phase: 'Doc check' },
  );
}

/**
 * How an agent finds a recorded commit's copy after a rebase. A conflict
 * resolution changes the patch, so the patch ID alone can miss it.
 */
const COPY_RULE = `Look in \`git -C ${worktree} log origin/${base}..HEAD\` for the commit whose \`git patch-id --stable\` matches the recorded one's (\`git -C ${worktree} show <old> | git patch-id --stable\`). When none matches, take the newest commit with the recorded one's subject. When none has that subject either, take the newest commit that changes a doc or skill file (\`git -C ${worktree} rev-list -1 origin/${base}..HEAD -- <the doc files>\`), or HEAD when none does. Every hash you write must be in \`git -C ${worktree} log origin/${base}..HEAD\`.`;

/**
 * Edits only the Deslop and Cold read lines of the live PR body, so the
 * published verify report and CI's chex tick stay as they are.
 */
async function retick(prRef, prRepo, ticks, rebased, label) {
  const mapping = rebased
    ? ` The branch was rebased since these commits were recorded, so first find each one's copy, and write the copies' short hashes. ${COPY_RULE}`
    : '';
  return agent(
    `Update the Checks lines of PR #${prRef} in ${prRepo}. Pass \`-R ${prRepo}\` to every \`gh\` command. Read the live body with \`gh pr view ${prRef} -R ${prRepo} --json body -q .body\`, and change only these two lines:
- [x] Deslop (${ticks.deslop})
- [x] Cold read (${ticks.coldRead})
${mapping}
Replace the existing Deslop and Cold read lines in place. When the body has no such lines, add them to its Checks section, and when it has no Checks section, add one where the repo's PR template puts it, with the template's other lines, such as \`- [ ] chex\`. Leave every other line as it is, including the report between the \`wringer:report\` markers and the chex line. Hold the body in a file only this run uses, made with \`mktemp\`, and write it with \`gh pr edit ${prRef} -R ${prRepo} --body-file <file>\`. Return the two hashes the body now names.${notes()}`,
    { label, model: 'haiku', effort: 'low', schema: RETICK_SCHEMA, phase: 'Watch CI' },
  );
}

phase('Implement');
enterStage('implement');
const verifyGate =
  verifyCommands && verifyCommands.length > 0
    ? `\nThe affected-scope gates miss cross-cutting breakage. Before your final commit, additionally run each of these from the worktree and get it green:\n${verifyCommands.map((c) => `- \`${c}\``).join('\n')}\n`
    : '';
const impl = await agent(
  `You are implementing a feature that has already been planned and agreed. Follow the plan; do not redesign it. If the plan is wrong in a way you cannot resolve locally, stop and return status=blocked with the reason rather than improvising a different design.
${REPO_RULES}
Setup: from the repo root, fetch origin and create the worktree if it does not exist (\`git worktree add ${worktree} -b ${branch} origin/${base}\`; if the branch or worktree already exists, reuse it), then set it up as the repo's docs say.

Before anything else, write the plan below to ${planFile}, byte for byte, replacing any copy already there: every later stage reads the plan from that file. Keep the folder out of git: append the line \`.build-feature/\` to \`$(git -C ${worktree} rev-parse --git-common-dir)/info/exclude\` when that file lacks it, and never commit anything under \`.build-feature/\`.

The plan:

${plan}

Implement the plan completely, including tests for new behaviour. Commit in logical increments. Pre-commit hooks often only fix lint and format on staged files, which proves nothing about types or behaviour. Before your final commit, run the repo's typecheck and the tests your change affects, as its docs describe, and get them green: later stages expect a branch that already passes.
${verifyGate}
Do not push and do not open a PR; later stages handle that.${notes()}`,
  { label: 'implement', model: builderModel, schema: IMPLEMENT_SCHEMA },
);

if (!impl)
  return {
    status: 'failed',
    stage: 'implement',
    branch,
    worktree,
    reason: 'implementer agent died or was skipped',
  };
if (impl.status === 'blocked') {
  return {
    status: 'blocked',
    stage: 'implement',
    branch,
    worktree,
    reason: impl.blockedReason,
  };
}
log(`Implemented: ${impl.summary}`);

let reviewSummary = { reviewedBy: [], minorFindings: [] };
if (reviewer === 'none') {
  log('Review skipped: review is "none"');
} else {
  phase('Review');
  enterStage('review');
  const gate = await runReviewGate();
  if (gate.stop) return gate.stop;
  reviewSummary = gate.summary;
}

phase('Doc check');
enterStage('doc-check');
const scan = await agent(scanPrompt + notes(), { label: 'scan-repo', model: 'haiku', effort: 'low', schema: SCAN_SCHEMA, phase: 'Doc check' });
if (!scan)
  return {
    status: 'failed',
    stage: 'scan',
    branch,
    worktree,
    reason: 'scout agent died or was skipped',
    ...reviewSummary,
  };

let docCheck = null;
const docSkillsFound = Boolean(scan.deslopSkillDir && scan.coldReadSkillDir);
const deletedDocs = scan.deletedDocFiles || [];
if (scan.docFiles.length === 0 && deletedDocs.length === 0) {
  log('Doc check skipped: the branch changes no doc or skill file');
} else if (scan.docFiles.length === 0) {
  // chex counts a deleted doc, so the body still needs its tick lines. No
  // text is left to deslop or read, so both name the branch's HEAD.
  log(`Doc check skipped: the branch only deletes ${deletedDocs.length} doc file(s)`);
  docCheck = { files: [], ticks: chooseTicks(scan.head, scan.head), stillDiffer: [], openItems: [] };
} else if (!docSkillsFound) {
  return {
    status: 'blocked',
    stage: 'doc-check',
    branch,
    worktree,
    reason: 'the branch changes doc files, but the scout found no deslop or cold-read skill to check them with',
    ...reviewSummary,
  };
} else if (scan.docFiles.length > MAX_DOC_FILES) {
  return {
    status: 'blocked',
    stage: 'doc-check',
    branch,
    worktree,
    reason: `the branch changes ${scan.docFiles.length} doc files, over the doc check's cap of ${MAX_DOC_FILES}; split the PR or run deslop and cold-read by hand`,
    ...reviewSummary,
  };
} else {
  log(`Doc check: ${scan.docFiles.length} doc file(s)`);
  const result = await runDocCheck(scan);
  if (result.stop) return { ...result.stop, ...reviewSummary };
  docCheck = result.docCheck;
  log(
    `Doc check done: Deslop at ${docCheck.ticks.deslop}, Cold read at ${docCheck.ticks.coldRead}, ${docCheck.stillDiffer.length} difference(s) left`,
  );
}
let ticks = docCheck ? docCheck.ticks : null;
// A later doc check, for a doc that only a later commit adds, turns the ticks on.
const tickLinesOn = () => Boolean(ticks && scan.checkLines);
const tickLines = tickLinesOn();
let verifyResult = null;

/** The fields every later result carries. */
function extras() {
  return {
    ...reviewSummary,
    docCheck: docCheck ? { ...docCheck, ticks } : null,
    verify: verifyResult,
  };
}

phase('Open PR');
enterStage('open-pr');
let checksSpec;
if (tickLines) {
  checksSpec = `The branch changes doc or skill files, and a doc check ran on them. In the template's Checks section, keep its other lines, such as \`- [ ] chex\` (CI ticks it), and write these two lines, each naming the short hash of the branch's copy of the commit:
- [x] Deslop (${ticks.deslop})
- [x] Cold read (${ticks.coldRead})
When the rebase in step 1 rewrote commits, find each commit's copy as follows. ${COPY_RULE} Return the two hashes you wrote as deslopCommit and coldReadCommit, always.`;
} else if (scan.docFiles.length === 0) {
  checksSpec = `The branch changes no doc or skill file: write the Checks section as the template says for that case.`;
} else {
  checksSpec = `Write the Checks section as the template says.`;
}
const verifySpec = scan.verifySkill
  ? 'Leave the Verification section as the template gives it, markers and all: a later stage publishes the verify report into it.'
  : 'The repo has no verify skill: write the Verification section, when the template has one, as the template says for that case.';
const prBodySpec = `Write the PR body from the repo's PR template and the branch's actual final diff (\`git -C ${worktree} diff origin/${base}...HEAD\`) — do not paraphrase second-hand summaries${issue ? `, starting with \`Closes #${issue}\`` : ''}. Hold the body in a file only this run uses: create it with \`mktemp\` and pass it with \`--body-file\`. Never write it to a fixed path such as \`/tmp/body.md\`: other runs write there at the same time, and a PR can get another run's body.

${checksSpec}

${verifySpec}

For orientation only, the implementer summarized the work as: ${impl.summary}`;
const prAction = prNumber
  ? `Update the existing PR #${prNumber}: refresh its body with \`gh pr edit ${prNumber}\` and mark it ready for review with \`gh pr ready ${prNumber}\`. Return its URL and number.`
  : `Open the PR with \`gh pr create --base ${base} --head ${branch}\`. Return the new PR's URL and number.`;
// gh picks its repo from the shell's folder, which can be another checkout.
const ghFromWorktree = `Run each \`gh\` command from inside the worktree (\`cd ${worktree} && gh ...\`), so gh resolves the worktree's repo and not the folder your shell starts in.`;
const pr = await agent(
  `Publish the feature branch in the worktree at ${worktree} as a PR against ${base}.

1. Bring the branch up to date: \`git -C ${worktree} fetch origin\` then \`git -C ${worktree} rebase origin/${base}\`. If the rebase hits conflicts, resolve them faithfully to both sides' intent (reinstall dependencies in the worktree if their manifests changed) and return resolvedConflicts=true; if it was clean or a no-op, return resolvedConflicts=false.
2. Push with \`git -C ${worktree} push -u origin ${branch}\`, adding \`--force-with-lease\` only if the rebase rewrote commits that were already pushed.
3. ${prAction} ${ghFromWorktree}

${prBodySpec}${notes()}`,
  {
    label: prNumber ? 'ready-pr' : 'open-pr',
    model: 'sonnet',
    schema: PR_SCHEMA,
  },
);
if (!pr)
  return {
    status: 'failed',
    stage: 'open-pr',
    branch,
    worktree,
    reason: 'PR agent died or was skipped',
  };
let rebaseConflicts = Boolean(pr.resolvedConflicts);
log(`${prNumber ? 'PR readied' : 'PR opened'}: ${pr.url}`);

// Every later gh call names the PR's repo, since the agent's shell starts in
// the session's folder, which can be another repo's checkout.
const prRepoMatch = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/\d+/.exec(pr.url || '');
if (!prRepoMatch)
  return {
    status: 'failed',
    stage: 'open-pr',
    branch,
    worktree,
    pr: pr.url,
    reason: `PR URL ${JSON.stringify(pr.url)} does not name a GitHub repo`,
  };
const prRepo = prRepoMatch[1];
// Without the hashes the body named, the ticks may name pre-rebase commits.
let ticksUnconfirmed = false;
if (tickLines && pr.deslopCommit && pr.coldReadCommit) {
  ticks = { deslop: pr.deslopCommit, coldRead: pr.coldReadCommit };
} else if (tickLines) {
  ticksUnconfirmed = true;
}

const docRuleLine = `The doc rule, which decides which files count as doc or skill files: ${scan.docRule}`;

/**
 * Keeps the doc ticks true after a later push. A doc file that a later commit
 * changed gets a deslop again, and the Deslop tick moves to that
 * commit; when no doc check ran yet, the file gets the whole doc check. A
 * rebase rewrote every commit, so both ticks move to their copies. Returns
 * `{ stop }` with the run's result, or `{ pushed }`.
 */
async function followDocChanges(docFilesChanged, rebased, tag) {
  const paths = docFilesChanged || [];
  const halt = (status, reason) => ({ stop: { status, stage: 'doc-check', branch, worktree, pr: pr.url, reason, ...extras() } });
  if (paths.length > 0 && !docSkillsFound)
    return halt('blocked', 'a later commit changes doc files, but the scout found no deslop or cold-read skill');
  if (paths.length > MAX_DOC_FILES)
    return halt('blocked', `a later commit changes ${paths.length} doc files, over the doc check's cap of ${MAX_DOC_FILES}`);
  const known = new Map(scan.docFiles.map((f) => [f.path, f]));
  const changed = paths.map(
    (path) => known.get(path) || { path, kind: path.includes('/skills/') ? 'skill' : 'doc', sections: ['the whole file'] },
  );
  let moved = false;
  // A record from a deletion-only branch read no text, so it counts as none.
  if (changed.length > 0 && (!docCheck || docCheck.files.length === 0)) {
    log(`${tag}: ${changed.length} doc file(s) changed after the scout, running the doc check on them`);
    const result = await runDocCheck({ ...scan, docFiles: changed }, `${tag}-`, true);
    if (result.stop) return { stop: { ...result.stop, pr: pr.url, ...extras() } };
    docCheck = result.docCheck;
    ticks = docCheck.ticks;
    moved = true;
  } else if (changed.length > 0) {
    log(`${tag}: ${changed.length} doc file(s) changed after the doc check, deslopping them again`);
    const commit = await deslopLaterChanges(scan, changed, ticks.deslop, `deslop-${tag}`);
    if (!commit) return halt('failed', 'the deslop agent died or was skipped');
    if (commit.blockedReason) return halt('blocked', commit.blockedReason);
    ticks = moveDeslopTick(ticks, commit.head);
    moved = true;
  }
  if (tickLinesOn() && (moved || rebased || ticksUnconfirmed)) {
    const updated = await retick(pr.number, prRepo, ticks, rebased || ticksUnconfirmed, `retick-${tag}`);
    if (!updated) return halt('failed', 'retick agent died or was skipped');
    ticks = { deslop: updated.deslopCommit, coldRead: updated.coldReadCommit };
    ticksUnconfirmed = false;
  }
  return { pushed: moved };
}

const VERIFY_BATCH_SIZE = 12;

/**
 * The first verify run. The first agent runs `bun verify report`, runs the
 * first batch of changed features itself, and publishes when none are left, so
 * a small list costs one agent. When features are left it returns them, and
 * the script starts a fresh agent for each next batch, one after another,
 * because the repo's verify target is shared in the worktree. The agent with
 * the last batch publishes the report and ends the run. Returns what the
 * single verify agent returns.
 */
async function runVerifyBatches(label) {
  const where = `for PR #${pr.number} in ${prRepo}, from the worktree at ${scan.worktreePath}`;
  const runRules = (kind) => `Run every feature in ${kind}, one at a time. Use the order the verify skill sets for them, and this order when it sets none. Record \`done\` for each one whose end state matches. You must run every feature in ${kind}. Skip one only for a failure that stops it, and then report the feature in skipped with the command that failed and its \`error.code\`. A feature that ran and did not match goes in unmatched with the end state you expected and what you got. Return each verdict you recorded in verdicts.`;
  const publishRules = `Publish the report into PR #${pr.number} as the skill says, then end the verify run as the skill says for the target in use, which is \`bun verify down\` unless the skill says otherwise. Return status=blocked with the reason in blockedReason when that teardown fails or you could not publish. Pass \`-R ${prRepo}\` to every \`gh\` command. Commits since a verdict can make it stale, so run \`bun verify report\` after you publish, return each feature in the published report with its verdict in reportVerdicts, and each changed feature it still marks as having no current verdict in unverified. Return the short hash of the HEAD you published at in head.`;
  const tail = `${REPO_RULES}
When the skill says to fix the app's code, fix it, commit (hooks must pass), and push without force. Never print a token or a secret.

${docRuleLine}
Return docFilesChanged for your commits.${notes()}`;
  const verdicts = new Map();
  const reasons = new Map();
  const docFiles = new Set();
  const take = (r, batch) => {
    // A batch can only answer for the features it was given.
    for (const d of (r && r.verdicts) || []) if (batch.includes(d.feature)) verdicts.set(d.feature, d);
    for (const u of (r && r.unmatched) || []) reasons.set(u.feature, u.reason);
    for (const u of (r && r.skipped) || []) {
      reasons.set(u.feature, `skipped after ${u.command || 'a failure with no command'} failed with error.code ${u.errorCode || '(none given)'}`);
    }
    for (const f of (r && r.docFilesChanged) || []) docFiles.add(f);
    if (!r) for (const f of batch) reasons.set(f, 'the batch agent died or was skipped');
  };
  const first = await agent(
    `Run the verify journeys that need a run ${where}. Load the verify skill at ${scan.verifySkill} and follow it. Run \`bun verify report\` as the skill says, from inside the worktree. Take each changed feature that has no current verdict, in the order the verify skill runs journeys, and in the order the report lists them when the skill sets none, and each feature the plan in ${planFile} names that has no current verdict. Run the first ${VERIFY_BATCH_SIZE} of them yourself, and return them in batch. ${runRules('your batch')}

When none are left, publish the report yourself. ${publishRules}

When features are left, return them in remaining, in order, and return the short hash of HEAD in head. Do not publish the report, and do not run \`bun verify down\`: the agent with the last batch does both.
${tail}`,
    { label, model: 'sonnet', schema: VERIFY_RUN_SCHEMA, phase: 'Verify' },
  );
  if (!first) return null;
  // When the agent leaves out batch, fall back on every feature it answered for.
  const answered = [...(first.verdicts || []), ...(first.unmatched || []), ...(first.skipped || [])].map((d) => d.feature);
  const firstBatch = [...new Set(first.batch && first.batch.length ? first.batch : answered)];
  const left = [...new Set(first.remaining || [])].filter((f) => !firstBatch.includes(f));
  const features = [...firstBatch, ...left];
  const batches = [];
  for (let i = 0; i < left.length; i += VERIFY_BATCH_SIZE) batches.push(left.slice(i, i + VERIFY_BATCH_SIZE));
  log(`Verify runs ${features.length} feature(s) in ${1 + batches.length} agent(s)`);
  take(first, firstBatch);
  let published = left.length === 0 ? first : null;
  // One batch at a time: the repo's verify target is shared in the worktree.
  for (const [i, batch] of batches.entries()) {
    const last = i === batches.length - 1;
    const r = await agent(
      `Run these verify journeys ${where}. Load the verify skill at ${scan.verifySkill} and follow it for each one:

${batch.map((f) => `- ${f}`).join('\n')}

${runRules('the list')}
${last ? `\nYou have the last batch, so publish the report yourself when you have run the list. ${publishRules}\n\nThese are the verdicts the earlier batches recorded:\n\n${JSON.stringify([...verdicts.values()], null, 2)}${(() => { const open = features.filter((f) => !batch.includes(f) && (!verdicts.has(f) || verdicts.get(f).verdict !== 'done')).map((f) => ({ feature: f, reason: reasons.get(f) || 'not run' })); return open.length ? `\n\nThese earlier features have no verdict, so leave them out of the report as the skill says:\n\n${JSON.stringify(open, null, 2)}` : ''; })()}\n\nLeave out of the report each feature in your own list that has no \`done\` verdict, as the skill says.` : 'Do not publish the report, and do not run `bun verify down`: the agent with the last batch does both.'}
${tail}`,
      { label: `${label}-batch-${i + 2}`, model: 'sonnet', schema: VERIFY_RUN_SCHEMA, phase: 'Verify' },
    );
    take(r, batch);
    if (last) published = r;
  }
  if (!published) return null;
  const unverified = features
    .filter((f) => !verdicts.has(f) || verdicts.get(f).verdict !== 'done')
    .map((f) => ({ feature: f, reason: reasons.get(f) || 'not run' }));
  // The report on disk is the truth: a later batch's commit can make an earlier verdict stale.
  const stale = (published.unverified || []).filter((f) => !unverified.some((u) => u.feature === f));
  // A batch's `done` counts only when the published report keeps it. Verdicts for features outside the list come from the report alone.
  const listedSet = new Set(features);
  const merged = new Map();
  for (const d of published.reportVerdicts || []) {
    if (!listedSet.has(d.feature) || (verdicts.get(d.feature) || {}).verdict === 'done') merged.set(d.feature, d);
  }
  for (const f of stale) merged.delete(f);
  const missing = features.filter((f) => verdicts.has(f) && !merged.has(f) && !stale.includes(f));
  const lost = [...stale, ...missing];
  // An agent that never published returns no status, which blocks the run. So does a published report with no list of verdicts or of unverified features, because an empty list is not a proof.
  const incomplete = published.status === 'published' && !(Array.isArray(published.reportVerdicts) && Array.isArray(published.unverified));
  const status = incomplete ? 'blocked' : published.status || 'blocked';
  return {
    status,
    unverified: [...unverified, ...lost.map((feature) => ({ feature, reason: 'the verdict is stale or missing from the published report' }))],
    verdicts: [...merged.values()],
    head: published.head || first.head || '',
    docFilesChanged: [...docFiles],
    blockedReason: published.blockedReason || (incomplete ? 'the publishing agent returned no list of report verdicts or of unverified features' : published.status ? undefined : 'the agent that held the last batch did not publish the report'),
  };
}

/**
 * Runs the repo's verify steps and publishes the report into the PR. A rerun,
 * after a CI fix or after the doc follow-up pushes, gets the earlier verdicts
 * and the commit they were recorded at, and rechecks only the features the
 * commits since then touch. `rebased` says a rebase rewrote that commit.
 */
async function runVerify(round, recheck = false, rebased = false) {
  const earlier = verifyResult && verifyResult.head ? verifyResult : null;
  if (verifyResult && !earlier) log('The last verify run returned no head, so the rerun checks the stale or missing verdicts');
  let scope = 'check each feature the branch changes, and each feature the plan in ' + planFile + ' names, record each verdict';
  let rerun = '';
  if (earlier && !rebased) {
    scope = 'check only the features the commits since the last report touch, record each verdict';
    rerun = `\n\nA previous run published a report, with the verdicts below, recorded at commit ${earlier.head}. Commits have been pushed since. Find the features they touch with the verify skill's report command against that commit, such as \`bun verify report --base ${earlier.head}\`, and check each feature it marks changed, and each feature whose verdict is now stale or missing. Keep every other verdict as it is, and never run the whole journey set again.\n\nThe earlier verdicts:\n\n${JSON.stringify(earlier.verdicts, null, 2)}`;
  } else if (round > 1 || recheck) {
    // A rebase rewrote the recorded commit, and a conflict resolution may sit
    // inside its copy, so only the verdicts' own staleness is safe to trust.
    scope = 'check only the features whose verdict is now stale or missing, record each verdict';
    const kept = earlier ? `\n\nThe earlier verdicts:\n\n${JSON.stringify(earlier.verdicts, null, 2)}` : '';
    rerun = `\n\nA previous run published a report, and commits have been pushed since${rebased ? ', including a rebase' : ''}. Keep every other verdict as it is, and never run the whole journey set again.${kept}`;
  }
  const label = recheck ? `verify-${round}-recheck` : `verify-${round}`;
  const firstRun = !earlier && round === 1 && !recheck;
  const v = firstRun ? await runVerifyBatches(label) : await agent(
    `Run the repo's verify steps for PR #${pr.number} in ${prRepo}, from the worktree at ${scan.worktreePath}. Load the verify skill at ${scan.verifySkill} and follow it: ${scope}, then publish the report into PR #${pr.number} as the skill says. Run each command from inside the worktree, and pass \`-R ${prRepo}\` to every \`gh\` command.${rerun}
${REPO_RULES}
When the skill says to fix the app's code, fix it, commit (hooks must pass), and push without force. Never print a token or a secret.

${docRuleLine}
Return docFilesChanged for your commits, each changed feature left with no current verdict in unverified, each feature's verdict in the published report in verdicts, and the short hash of the HEAD you published at in head. Return status=blocked with the reason when you could not publish.${notes()}`,
    { label, model: 'sonnet', schema: VERIFY_SCHEMA, phase: 'Verify' },
  );
  if (!v) return { stop: { status: 'failed', stage: 'verify', branch, worktree, pr: pr.url, reason: 'verify agent died or was skipped', ...extras() } };
  // A rerun reports only what it rechecked, so the earlier verdicts carry forward.
  const verdicts = new Map(((earlier && earlier.verdicts) || []).map((d) => [d.feature, d]));
  for (const d of v.verdicts || []) verdicts.set(d.feature, d);
  verifyResult = { status: v.status, unverified: v.unverified, head: v.head || '', verdicts: [...verdicts.values()] };
  // Its pushed doc commits need their ticks moved, even when it blocks.
  const followed = await followDocChanges(v.docFilesChanged, false, label);
  if (followed.stop) return followed;
  if (v.status === 'blocked' || v.unverified.length > 0) {
    return {
      stop: {
        status: 'blocked',
        stage: 'verify',
        branch,
        worktree,
        pr: pr.url,
        reason: v.status === 'blocked' ? v.blockedReason : `${v.unverified.length} changed feature(s) have no verdict`,
        ...extras(),
      },
    };
  }
  if (followed.pushed && recheck) {
    return {
      stop: {
        status: 'blocked',
        stage: 'verify',
        branch,
        worktree,
        pr: pr.url,
        reason: 'the verify recheck changed docs again, and the deslop push after it may have made a verdict stale',
        ...extras(),
      },
    };
  }
  if (followed.pushed) return runVerify(round, true);
  return {};
}

// The open-PR agent didn't confirm the hashes it ticked, so check them now.
if (ticksUnconfirmed) {
  const confirmed = await followDocChanges([], true, 'open-pr');
  if (confirmed.stop) return confirmed.stop;
}

// CI goes green first, then verify runs once. A CI fix after verify reruns
// only the features its diff touches.
const beforeVerify = await watchUntilGreen(Boolean(scan.verifySkill), 0, 0);
if (beforeVerify.stop) return beforeVerify.stop;

if (scan.verifySkill) {
  phase('Verify');
  enterStage('verify');
  const verified = await runVerify(1);
  if (verified.stop) return verified.stop;
  log(`Verify report published to ${pr.url}`);
  const afterVerify = await watchUntilGreen(false, beforeVerify.rounds, beforeVerify.fixes);
  if (afterVerify.stop) return afterVerify.stop;
} else {
  log('Verify skipped: the repo has no verify skill');
}

return {
  status: 'ready',
  pr: pr.url,
  branch,
  worktree,
  summary: impl.summary,
  rebaseConflicts,
  ...extras(),
};

/**
 * Watches CI and sends a fixer until it is green. While gatePending, the verify
 * gate's failure is expected, because no report is published yet. After verify,
 * a fix reruns verify, which checks only the features the fix touches.
 */
async function watchUntilGreen(gatePending, roundsSoFar, fixesSoFar) {
// The fix budget counts fixes, so a green watch before verify spends none of it.
let fixes = fixesSoFar;
phase('Watch CI');
enterStage('watch-ci');
const gateLine = gatePending
  ? '\n\nNo verify report is published yet, so the verify gate check (its name contains "verify" and "gate") is expected to fail: count it as passed, and never list it as a failure.'
  : '';
for (let round = roundsSoFar; ; round++) {
  const ci = await agent(
    `Watch CI for PR #${pr.number} in ${prRepo} until every check completes.${gateLine} Pass \`-R ${prRepo}\` to every \`gh\` command: your shell may start in another repo's folder. Run \`gh pr checks ${pr.number} -R ${prRepo} --watch\` with a 600000ms timeout; if the command times out while checks are still pending, simply run it again — loop until it exits on its own.

If \`gh pr checks\` reports no checks at all (it can exit immediately), do NOT assume green: run \`gh pr view ${pr.number} -R ${prRepo} --json mergeable,mergeStateStatus\`. If the PR is CONFLICTING, return conclusion=red with a single failures entry using check "merge-conflict" and what gh reported as the summary. If it is mergeable and checks simply have not started yet, wait briefly and watch again. If the repo has no CI at all, return conclusion=green.

When all checks have completed: if everything passed, return conclusion=green with an empty failures array. If anything failed, pull the failing logs (\`gh run view <run-id> -R ${prRepo} --log-failed\`, run ids via \`gh pr checks ${pr.number} -R ${prRepo}\` / \`gh run list -R ${prRepo} --branch ${branch}\`) and return one failures entry per failing check with the decisive log lines as the excerpt. Do not attempt any fixes.${notes()}`,
    {
      label: `watch-ci-${round + 1}`,
      model: 'haiku',
      effort: 'low',
      schema: CI_SCHEMA,
      phase: 'Watch CI',
    },
  );
  if (!ci)
    return { stop: {
      status: 'failed',
      stage: 'watch-ci',
      branch,
      worktree,
      pr: pr.url,
      reason: 'CI watcher died or was skipped',
      ...extras(),
    } };

  if (ci.conclusion === 'green') return { rounds: round + 1, fixes };
  if (fixes >= MAX_FIX_ROUNDS) {
    return { stop: {
      status: 'ci-failed',
      pr: pr.url,
      branch,
      worktree,
      reason: `CI still red after ${MAX_FIX_ROUNDS} fix rounds`,
      failures: ci.failures,
      rebaseConflicts,
      ...extras(),
    } };
  }

  log(
    `CI red (${ci.failures.map((f) => f.check).join(', ')}), dispatching fixer (round ${round + 1})`,
  );
  const fix = await agent(
    `CI is failing on PR #${pr.number} in ${prRepo} (branch ${branch}, worktree at ${worktree}). Pass \`-R ${prRepo}\` to every \`gh\` command, such as \`gh run view <run-id> -R ${prRepo} --log-failed\`: your shell may start in another repo's folder. Diagnose and fix these failures — reproduce locally where possible before changing code, and fix causes, not symptoms:
${REPO_RULES}
${JSON.stringify(ci.failures, null, 2)}

If a failure's check is "merge-conflict", the branch has fallen behind ${base}: \`git -C ${worktree} fetch origin\`, rebase onto origin/${base}, resolve conflicts faithfully to both sides' intent (reinstall dependencies in the worktree if their manifests changed), push with \`--force-with-lease\` — that flag is allowed for this case ONLY — and return resolvedConflicts=true if you resolved conflicts by hand.

For every other failure, commit the fixes (hooks must pass) and push to the existing branch without force.

${docRuleLine}
Return docFilesChanged for your commits.${notes()}`,
    {
      label: `fix-ci-${round + 1}`,
      model: builderModel,
      schema: CI_FIX_SCHEMA,
      phase: 'Watch CI',
    },
  );
  if (!fix || fix.status === 'blocked') {
    return { stop: {
      status: 'blocked',
      stage: 'ci-fix',
      branch,
      worktree,
      pr: pr.url,
      reason: fix ? fix.blockedReason : 'CI fixer died or was skipped',
      failures: ci.failures,
      rebaseConflicts,
      ...extras(),
    } };
  }
  fixes += 1;
  if (fix.resolvedConflicts) rebaseConflicts = true;
  const rebased = ci.failures.some((f) => f.check === 'merge-conflict');
  const followed = await followDocChanges(fix.docFilesChanged, rebased, `ci-${round + 1}`);
  if (followed.stop) return { stop: { ...followed.stop, rebaseConflicts } };
  if (scan.verifySkill && !gatePending) {
    const verified = await runVerify(round + 2, false, rebased);
    if (verified.stop) return { stop: { ...verified.stop, rebaseConflicts } };
  }
}
}
