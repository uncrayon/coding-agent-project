export interface Recipe {
  id: string;
  title: string;
  description: string;
  instructions: string;
  budgetNanousd: number;
}

const SHARED = "Keep the task board up to date with the plan and progress. Work in the session workspace. Before finishing, report what changed, what you verified, and any remaining risks. Never claim a check passed unless you ran it.";

export const DEFAULT_RECIPE: Recipe = {
  id: "complete-task",
  title: "Complete a task",
  description: "Plan the work, carry it out, and return a result you can review.",
  instructions: `${SHARED} Start by publishing a short plan to the task board. Keep the plan specific to the user's outcome. Use helpers only when their independent work improves the result. Save checkpoints when meaningful changes are complete.`,
  budgetNanousd: 2_000_000_000,
};

export const RECIPES: readonly Recipe[] = [
  {
    id: "fix-test",
    title: "Fix a failing test",
    description: "Finds why it fails, fixes it, and adds a test so it stays fixed.",
    instructions: `${SHARED} Reproduce the failure first. Fix its cause without changing public behavior outside the requested scope. Add a regression test and run the affected checks. When supported by the selected harness and approval policy, delegate the regression test and an independent review to helpers with separate workspaces.`,
    budgetNanousd: 2_000_000_000,
  },
  {
    id: "review-pr",
    title: "Review a pull request",
    description: "Careful readers return one short list of concrete risks.",
    instructions: `${SHARED} Review the requested change without editing the project. Check correctness, security, and maintainability independently. Use independent reviewers when the harness and approval policy support them. Verify every finding against the code and provide file locations. Report only actionable findings.`,
    budgetNanousd: 1_000_000_000,
  },
  {
    id: "upgrade-dependency",
    title: "Upgrade a dependency",
    description: "Updates it, repairs what breaks, and shows the checks that ran.",
    instructions: `${SHARED} Identify the requested dependency and version. Read its official migration guidance. Update the dependency and lockfile together, repair affected callers, and run the relevant build and tests. Do not update unrelated packages.`,
    budgetNanousd: 2_000_000_000,
  },
  {
    id: "explain-codebase",
    title: "Explain this codebase",
    description: "A plain-language tour of how it fits together. Changes nothing.",
    instructions: `${SHARED} Inspect the project without editing files. Explain its architecture, the main runtime flow, and where a reader should start. Support the explanation with specific code references and distinguish observations from guesses.`,
    budgetNanousd: 2_000_000_000,
  },
  {
    id: "release-notes",
    title: "Draft release notes",
    description: "Turns the recorded changes into notes you can review.",
    instructions: `${SHARED} Inspect the requested release range in version control. Write user-facing release notes from those changes. Separate new behavior, fixes, and required migration steps. Do not invent a release range or claim an unreleased change has shipped. Return the draft in your answer.`,
    budgetNanousd: 2_000_000_000,
  },
];
