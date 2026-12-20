import { readdirSync, rmSync } from 'node:fs';
const [component, output] = process.argv.slice(2);
if (!['cli', 'engine'].includes(component) || !output) throw new Error('用法：build-components.mjs cli|engine <outfile>');
const expectedBun = (await Bun.file('.bun-version').text()).trim();
if (Bun.version !== expectedBun) {
  throw new Error(`Bun 工具链版本不匹配：当前为 ${Bun.version}（${process.execPath}），.bun-version 锁定为 ${expectedBun}`);
}
const version = process.env.MAGIC_BUILD_VERSION ?? (await Bun.file('package.json').json()).version;
const buildNumber = process.env.MAGIC_BUILD_NUMBER ?? '';
// Ink imports node:process, so Bun's global process.env define does not fold its DEV guard.
// Strip that optional debugger branch at build time; ship no DevTools or external JS dependencies.
let softwareVersionApplied = false
let inkProductionApplied = false
const BUN_BUILD_TEMP = /^\..+\.bun-build$/
const beforeTemps = new Set(readdirSync('.').filter((name) => BUN_BUILD_TEMP.test(name)))
let result
try {
  result = await Bun.build({
    entrypoints: [`apps/${component === 'engine' ? 'engine' : 'cli'}/src/${component}.ts`],
    metafile: true,
    compile: { target: 'bun-darwin-arm64', outfile: output, autoloadDotenv: false, autoloadBunfig: false },
    minify: { syntax: true },
    define: { 'process.env.NODE_ENV': '"production"' },
    plugins: [{
      name: 'software-version',
      setup(build) {
        build.onLoad({ filter: /\/protocol\/src\/conversation\/native\.ts$/ }, async ({ path }) => {
          const source = await Bun.file(path).text()
          const versionRe = /export const SOFTWARE_VERSION = '[^']+'/
          const buildRe = /export const SOFTWARE_BUILD = '[^']*'/
          if (!versionRe.test(source) || !buildRe.test(source)) {
            throw new Error('software-version 插件未找到 SOFTWARE_VERSION 或 SOFTWARE_BUILD 声明')
          }
          softwareVersionApplied = true
          return {
            contents: source
              .replace(versionRe, `export const SOFTWARE_VERSION = ${JSON.stringify(version)}`)
              .replace(buildRe, `export const SOFTWARE_BUILD = ${JSON.stringify(buildNumber)}`),
            loader: 'ts',
          }
        });
      },
    }, {
      name: 'ink-production',
      setup(build) {
        build.onLoad({ filter: /\/ink\/build\/(ink|reconciler)\.js$/ }, async ({ path }) => {
          inkProductionApplied = true
          return {
            contents: (await Bun.file(path).text()).replaceAll("process.env['DEV'] === 'true'", 'false'),
            loader: 'js',
          }
        });
      },
    }],
  });
} finally {
  for (const name of readdirSync('.')) {
    if (BUN_BUILD_TEMP.test(name) && !beforeTemps.has(name)) {
      rmSync(name, { force: true });
    }
  }
}
if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}
if (!softwareVersionApplied) {
  throw new Error('software-version 插件未命中 /protocol/src/conversation/native.ts');
}
if (component === 'cli' && !inkProductionApplied) {
  throw new Error('ink-production 插件未命中 ink/build/(ink|reconciler).js');
}

// 核对实际进入产物的模块；元数据只用于本次检查，不留下额外构建报告。
const forbidden = component === 'engine'
  ? /(?:^|\/)(?:packages\/tui\/|apps\/cli\/|node_modules\/(?:ink|react|react-reconciler)\/)/
  : /(?:^|\/)(?:packages\/(?:engine|agent-core|coding)\/|apps\/engine\/|node_modules\/(?:ai|@ai-sdk\/|@modelcontextprotocol\/sdk)\/)/;
if (!result.metafile) throw new Error('构建未返回依赖元数据');
let bundled = 0;
for (const artifact of Object.values(result.metafile.outputs)) {
  for (const [path, input] of Object.entries(artifact.inputs)) {
    if (input.bytesInOutput > 0) bundled++;
    if (input.bytesInOutput > 0 && forbidden.test(path)) throw new Error(`${component} 产物越界依赖：${path}`);
  }
}
if (bundled === 0) throw new Error('构建依赖元数据没有产物贡献，无法验证边界');
console.log(`${component}: ${bundled} 个实际产物模块，依赖边界通过`);
