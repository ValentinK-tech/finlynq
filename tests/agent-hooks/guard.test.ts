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
    ["open a PR without naming the fork", "gh pr create --title x --body y"],
    ["comment on an issue without naming the fork", "gh issue comment 12 --body hello"],
    ["edit an issue without naming the fork", "gh issue edit 12 --add-label in-progress"],
    ["merge without naming the fork", "gh pr merge 12 --merge --delete-branch"],
    ["API POST with an attached method flag", "gh api --method=POST repos/o/r/issues -f title=x"],
    ["API field with an attached value", "gh api repos/o/r/issues -fbody=x"],
    ["API write with no fork in the path", "gh api -XPOST repos/o/r/issues"],
    ["GraphQL mutation", "gh api graphql -f query=mutation{addComment(input:{subjectId:\"x\"}){clientMutationId}}"],
    ["canonical repository named in capitals", "gh issue comment 12 -R FINLYNQ/finlynq --body hello"],
    ["a later -R overrides the fork name", "gh issue comment 1 -R ValentinK-tech/finlynq --repo someone/else --body x"],
    ["lowercase -r is --reviewer, not the repo", "gh pr create -r ValentinK-tech/finlynq --title x"],
    ["backslash before gh", "\\gh issue comment 5 --body hi"],
    ["fork path hidden after the endpoint", "gh api -X POST repositories/123/issues -H x:repos/ValentinK-tech/finlynq/"],
    ["GraphQL write read from a file", "gh api graphql -F query=@m.graphql -f n=repos/ValentinK-tech/finlynq/"],
    ["variable set without naming the fork", "gh variable set X --body y"],
    ["update-branch without naming the fork", "gh pr update-branch 12"],
    ["env prefix", "env gh issue comment 1 -b x"],
    ["bash -c wrapper", "bash -c \"gh issue comment 1 -b x\""],
    ["loop body", "for n in 1; do gh issue comment $n -b x; done"],
    ["xargs", "xargs gh issue comment 1 -b x"],
    ["upper-case command word", "GH issue create -t a -b b"],
    ["bundled short flag hides -F", "gh api -iF body=x repos/o/r/issues/1/comments"],
    ["dot segments in the endpoint", "gh api -XPOST repos/valentink-tech/finlynq/../../finlynq/issues/1/comments -f body=x"],
    ["a commit message that mentions a gh write", "git commit -m 'gh pr create is blocked without -R'"],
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
    ["open a PR on the fork", "gh pr create -R ValentinK-tech/finlynq --base main --head issue-12-fix --title x --body-file body.md"],
    ["comment on a fork issue", "gh issue comment 12 -R ValentinK-tech/finlynq --body-file c.md"],
    ["write through the API on the fork", "gh api repos/ValentinK-tech/finlynq/issues -f title=x"],
    ["PATCH the fork repository itself", "gh api -X PATCH repos/ValentinK-tech/finlynq -f name=x"],
    ["set a secret on the fork", "gh secret set NAME -R ValentinK-tech/finlynq"],
    ["a commit message that mentions gh", "git commit -F msg.txt"],
  ])("%s", (_label, command) => {
    const { code } = run(command);
    expect(code).toBe(0);
  });
});
