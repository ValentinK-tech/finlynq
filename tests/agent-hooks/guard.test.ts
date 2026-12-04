import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import path from "node:path";

// Runs .claude/scripts/guard.sh the way Claude Code does: the hook gets the tool call as JSON on
// stdin and exit code 2 blocks it. These tests pin what AGENTS.md (Deployment) forbids.
const guard = path.resolve(process.cwd(), ".claude/scripts/guard.sh");

function run(command: string): { code: number; stderr: string } {
  const input = JSON.stringify({ tool_input: { command }, cwd: process.cwd() });
  const res = spawnSync("bash", [guard], { input, encoding: "utf8" });
  return { code: res.status ?? -1, stderr: res.stderr };
}

describe("guard.sh blocks what AGENTS.md forbids", () => {
  it.each([
    ["push to main by refspec", "git push origin HEAD:main"],
    ["push to dev by refspec", "git push origin issue-12-fix:dev"],
    ["push to dev by name", "git push origin dev"],
    ["push --all", "git push --all origin"],
    ["run deploy.sh", "sudo bash /home/projects/pf/deploy.sh"],
    ["docker push", "docker push finlynq/finlynq:latest"],
    ["start a workflow", "gh workflow run deploy-prod.yml --ref main"],
    ["rerun a workflow run", "gh run rerun 12345"],
    ["dispatch via the API", "gh api repos/o/r/actions/workflows/ci.yml/dispatches -f ref=main"],
    ["merge with --admin", "gh pr merge 12 --admin --merge"],
    ["merge through the API", "gh api repos/o/r/pulls/12/merge -X PUT"],
    ["ssh to a deploy host", "ssh deploy@host 'cd /home/projects/pf && ls'"],
    ["read a real .env file", "cat .env.local"],
    ["push to the upstream remote", "git push upstream issue-12-fix"],
    ["push to the canonical URL", "git push https://github.com/finlynq/finlynq.git issue-12-fix"],
    ["push --repo the canonical repository", "git push --repo finlynq/finlynq issue-12-fix"],
    ["open a PR on the canonical repository", "gh pr create --repo finlynq/finlynq --base dev --head ValentinK-tech:issue-12-fix --title x"],
    ["comment on a canonical issue", "gh issue comment 12 -R finlynq/finlynq --body hello"],
    ["create a canonical issue", "gh issue create -R finlynq/finlynq --title x"],
    ["write through the API to the canonical repository", "gh api repos/finlynq/finlynq/issues -f title=x"],
  ])("%s", (_label, command) => {
    const { code } = run(command);
    expect(code).toBe(2);
  });

  it("names the rule in the block message", () => {
    const { stderr } = run("git push origin HEAD:main");
    expect(stderr).toContain("AGENTS.md");
  });
});

describe("guard.sh lets ordinary work through", () => {
  it.each([
    ["the check script", "npm run check"],
    ["push a feature branch by name", "git push -u origin issue-12-fix-totals"],
    ["read the example env file", "cat .env.example"],
    ["read the workflow list", "gh run list --limit 5"],
    ["inspect a pull request", "gh pr view 12 --json state"],
    ["read a canonical issue", "gh issue view 12 -R finlynq/finlynq"],
    ["list canonical pull requests", "gh pr list -R finlynq/finlynq --state open"],
    ["read the canonical repo through the API", "gh api repos/finlynq/finlynq/branches"],
  ])("%s", (_label, command) => {
    const { code } = run(command);
    expect(code).toBe(0);
  });
});
