import { expect, ipcCalls, stubDesktop, test } from "./fixtures";

test("shows the recorded base, direct merges and changes, and saves a review for the local branch", async ({
  workbench: page,
}, info) => {
  await stubDesktop(page);
  await page.evaluate(async () => {
    const h = window.__ipc.handlers;
    const root = "/dev/acme-api";
    const branch = "feature/orders";
    const headCommit = "123456789abcdef";
    let data: unknown = null;
    const status = { head: branch, headCommit, upstream: null, ahead: 0, behind: 0, operation: null };
    h.vcs_roots = () => [{ root, ...status }];
    h.vcs_branch_info = () => status;
    h.vcs_status = () => [];
    h.vcs_branches = () => [
      {
        name: branch,
        description: "Order tracking\nhttps://example.org/123",
        current: true,
        remote: false,
        commit: headCommit,
      },
      { name: "develop", remote: false, current: false, commit: "abcdef0123" },
    ];
    h.vcs_branch_record = () => ({ source: "refs/heads/develop", start: "abcdef0123", inferred: false, data });
    h.vcs_save_branch_record = (args) => {
      data = args.data;
      return null;
    };
    h.vcs_branch_history = () => ({
      tip: headCommit,
      base: "abcdef0123",
      commits: 3,
      limited: false,
      merges: [
        {
          subject: "Merge branch 'fix/callback' into feature/orders",
          timestamp: "1760000000",
          parents: ["abcd"],
          fastForward: false,
          commit: "0123456789",
        },
        { subject: "origin/develop", timestamp: "1750000000", parents: [], fastForward: true, commit: "3456789012" },
      ],
    });
    h.vcs_diff_revisions = () =>
      ["Orders.java", "Order.java", "V12__orders.sql", "application.yml"].map((path) => ({
        path,
        kind: "added",
        oldPath: null,
      }));
    h.vcs_diff_numstat = () => [{ path: "Orders.java", added: 22, removed: 3 }];
    h.vcs_file_at = ({ path }) =>
      String(path).endsWith("Orders.java")
        ? '@RequestMapping("/orders") class Orders { @PostMapping("/track") void track() {} }'
        : String(path).endsWith("Order.java")
          ? '@TableName("orders") class Order { private String status; }'
          : String(path).endsWith(".sql")
            ? "ALTER TABLE orders ADD COLUMN status varchar(50);"
            : "spring:\n  password: notreal";
    const module = "/src/features/vcs/store.ts";
    const { useVcs, refreshNow } = await import(/* @vite-ignore */ module);
    useVcs.setState({ available: true, root, repo: root, branchesLoaded: false, stashesLoaded: false });
    await refreshNow();
  });
  await page.getByRole("button", { name: "Branch development record", exact: true }).click();
  const panel = page.locator("#openidea-git-panel-branchRecord");
  await expect(panel.getByText("POST /orders/track")).toBeVisible();
  await expect(panel.getByText("ADD orders.status")).toBeVisible();
  await expect(panel.getByText("fix/callback")).toBeVisible();
  await expect(panel.getByText("origin/develop")).toBeVisible();
  await expect(panel.getByText("spring.password")).toBeVisible();
  await expect(panel).not.toContainText("notreal");
  await expect(panel.getByLabel("Branch note")).toHaveValue("Order tracking");
  await expect(panel.getByLabel("Requirement link")).toHaveValue("https://example.org/123");
  await panel.getByLabel("Requirement name").fill("Order tracking");
  await panel.getByRole("checkbox", { name: "Migration scripts ready" }).check();
  await panel.getByRole("button", { name: "Save", exact: true }).click();
  await expect(panel.getByText("Saved locally")).toBeVisible();
  const [saved] = (await ipcCalls(page, "vcs_save_branch_record")) as { branch: string; data: string }[];
  expect(saved?.branch).toBe("feature/orders");
  expect(JSON.parse(saved!.data)).toMatchObject({
    base: "refs/heads/develop",
    title: "Order tracking",
    checked: [false, true, false, false],
  });
  await expect.poll(() => ipcCalls(page, "vcs_set_branch_description")).toHaveLength(0);
  await panel.evaluate((el) => {
    const p = el.firstElementChild!;
    p.scrollTop = 0;
  });
  await page.screenshot({ path: info.outputPath("record-light.png") });
  await page.evaluate(async () => {
    const mod = "/src/workbench/theme.ts";
    await (await import(/* @vite-ignore */ mod)).setTheme("dark");
  });
  await page.setViewportSize({ width: 880, height: 640 });
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await expect.poll(() => panel.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThan(3);
  await page.screenshot({ path: info.outputPath("record-dark.png") });
  await page.getByRole("tab", { name: "Log", exact: true }).click();
  await page.getByRole("tab", { name: "Development record", exact: true }).click();
  await expect(panel.getByLabel("Requirement name")).toHaveValue("Order tracking");
});
