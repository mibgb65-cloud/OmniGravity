import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import pkg from "../package.json";

const root = resolve(import.meta.dir, "..");
process.chdir(root);
const [action, host, ...extra] = process.argv.slice(2);
if ((action !== undefined && action !== "--publish") || extra.length) {
  throw Error("用法：bun scripts/dist.ts [--publish [Magpie 源码目录]]");
}
if (Bun.version !== pkg.devDependencies.bun) throw Error(`请使用项目锁定的 Bun ${pkg.devDependencies.bun}`);

const build = await Bun.build({
  entrypoints: ["./src/index.ts"],
  target: "bun",
  format: "esm",
  minify: false,
  sourcemap: "none",
  env: "disable",
  define: { OMNIGRAVITY_DIST: "true" },
});
if (!build.success || build.outputs.length !== 1) throw Error("插件构建失败或产生了额外文件");
const code = await build.outputs[0].text();
if (/offline-a-|offline-signature|offline\.invalid|src\/host\/offline\.ts|\.createServer\(/.test(code)) {
  throw Error("发布包仍包含离线模拟器或回环登录服务");
}

// 白名单生成清单，避免继承开发脚本、安装钩子或仅用于开发的依赖。
const { name, version, description, magpie } = pkg;
const manifest = {
  name, version, private: true, type: "module", description, magpie,
  main: "index.js", exports: { ".": "./index.js" },
};
const files = new Map([
  ["index.js", code],
  ["package.json", JSON.stringify(manifest, null, 2) + "\n"],
]);
if (!existsSync("dist")) mkdirSync("dist");
if (!lstatSync("dist").isDirectory()) throw Error("dist 必须是本地目录");
for (const entry of readdirSync("dist")) {
  const stat = lstatSync(`dist/${entry}`);
  if (!files.has(entry) || !stat.isFile() || stat.nlink !== 1) {
    throw Error("dist 中有非构建文件或链接，请先人工检查");
  }
}
for (const [file, text] of files) {
  if (/\p{Cf}/u.test(text)) throw Error(`${file} 含有不可见格式字符`);
  writeFileSync(`dist/${file}`, text);
  console.log(`${file}: ${Buffer.byteLength(text)} bytes`);
}
console.log(`OmniGravity ${version} 精简包已生成`);

function git(args: string[], input?: string) {
  return execFileSync("git", args, { encoding: "utf8", input }).trim();
}

if (action === "--publish") {
  const source = git(["rev-parse", "HEAD"]);
  if (git(["branch", "--show-current"]) !== "main" || git(["status", "--porcelain"])) {
    throw Error("请从干净的 main 工作区发布");
  }
  const remote = git(["remote", "get-url", "--push", "origin"]);
  if (remote !== "https://github.com/mibgb65-cloud/OmniGravity.git") throw Error("请核对 origin 推送地址");
  const refs = git(["ls-remote", "--heads", remote, "main", "dist"]).split("\n");
  if (!refs.includes(`${source}\trefs/heads/main`)) throw Error("请先将当前 main 推送到 GitHub");
  execFileSync(process.execPath, ["tests/host-smoke.ts", "--dist", ...(host ? [resolve(host)] : [])], {
    stdio: "inherit",
  });

  // 直接从已构建的两个文件生成独立 Git 树，不切换工作区、不继承 main 的历史或暂存区。
  const entries = Array.from(files, ([file, text]) => {
    const blob = git(["hash-object", "-w", "--stdin"], text);
    return `100644 blob ${blob}\t${file}\n`;
  });
  const tree = git(["mktree"], entries.join(""));
  const parent = refs.find(line => line.endsWith("\trefs/heads/dist"))?.split("\t")[0];
  if (parent) {
    git(["fetch", "--no-tags", remote, "refs/heads/dist"]);
    if (git(["rev-parse", "FETCH_HEAD"]) !== parent) throw Error("远端 dist 已变化，请重新核对");
    if (git(["rev-parse", `${parent}^{tree}`]) === tree) {
      console.log("远端已是相同产物，无需发布");
      process.exit(0);
    }
  }
  const commit = git(["commit-tree", tree, ...(parent ? ["-p", parent] : []),
    "-m", `发布 OmniGravity ${version}（源码 ${source}）`]);
  git(["push", "origin", `${commit}:refs/heads/dist`]);
  console.log(`已发布 dist：${commit}`);
}
