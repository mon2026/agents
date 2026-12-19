/** 产品仓库公开部署工作流。只在 workflow_dispatch 时运行，部署前先跑测试。 */
export const PUBLIC_DEPLOY_WORKFLOW_PATH = ".github/workflows/public-deploy.yml";

export const PUBLIC_DEPLOY_WORKFLOW = `name: Public deploy
on:
  workflow_dispatch:
jobs:
  deploy:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
          cache: npm
      - run: npm ci
      - run: npm test
      - run: npx wrangler deploy --var PUBLIC_ACCESS:true
        env:
          CLOUDFLARE_API_TOKEN: \${{ secrets.CLOUDFLARE_API_TOKEN }}
          CLOUDFLARE_ACCOUNT_ID: \${{ secrets.CLOUDFLARE_ACCOUNT_ID }}
`;
