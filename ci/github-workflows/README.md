# GitHub Actions workflows

These workflows are staged here rather than in `.github/workflows/` because the automation
token that created the branch lacks the GitHub `workflows` permission scope, which GitHub
requires to create or modify workflow files.

## Activate

```bash
mkdir -p .github/workflows
git mv ci/github-workflows/ci.yml     .github/workflows/ci.yml
git mv ci/github-workflows/deploy.yml .github/workflows/deploy.yml
git commit -m "ci: activate GitHub Actions workflows"
git push
```

## `ci.yml`

Runs on every push and pull request: install → typecheck → test → build the Worker bundle →
run the end-to-end smoke suite against the local `workerd` runtime.

## `deploy.yml`

Runs on pushes to `main` and on manual dispatch: typecheck → test → `wrangler deploy` →
verify production with the smoke suite.

Required repository secrets:

| Secret | Source |
| --- | --- |
| `CLOUDFLARE_API_TOKEN` | Cloudflare dashboard → My Profile → API Tokens → *Edit Cloudflare Workers* |
| `CLOUDFLARE_ACCOUNT_ID` | Cloudflare dashboard → Workers & Pages → Account ID |

Optional repository variable `PRODUCTION_URL` enables post-deploy production verification.
