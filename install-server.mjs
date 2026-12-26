// Run once from the extension directory. No dependencies or network access.
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const isHost = dir => ['server.js', 'src/plugin-loader.js', 'src/endpoints/secrets.js'].every(f => existsSync(join(dir, f)));
const args = process.argv.slice(2);
let root = resolve(args.find(a => !a.startsWith('--')) || here);
while (!isHost(root) && root !== dirname(root)) root = dirname(root);
if (!isHost(root)) throw Error('请在酒馆扩展目录内运行，或传入酒馆根目录路径。');
const file = 'st-prompt-cache.mjs';
const plugins = join(root, 'plugins');
const config = join(root, 'config.yaml');
mkdirSync(plugins, { recursive: true });
const yaml = readFileSync(config, 'utf8');
const enable = !/^enableServerPlugins:[ \t]+true\s*(?:#.*)?$/m.test(yaml);
if (enable) {
    if (!args.includes('--enable')) throw Error('请先检查 plugins 目录，确认信任其中所有插件后加 --enable 运行。');
    const others = readdirSync(plugins).filter(f => ![file, '.gitkeep', 'package.json', 'package-lock.json'].includes(f));
    if (others.length) throw Error('发现其他服务端插件，请手动审核后设置 enableServerPlugins: true 再安装。');
    if (!/^enableServerPlugins:[ \t]+false[ \t]*(?:#.*)?\r?$/m.test(yaml)) throw Error('请手动设置 enableServerPlugins: true。');
}
const target = join(plugins, file);
const source = join(here, 'server', file);
if (existsSync(target) && !readFileSync(target).equals(readFileSync(source))) {
    copyFileSync(target, target + '.' + Date.now() + '.bak');
}
copyFileSync(source, target + '.tmp');
renameSync(target + '.tmp', target);
if (enable) {
    const backup = config + '.stpc-' + Date.now() + '.bak';
    copyFileSync(config, backup);
    console.log('配置备份', backup);
    writeFileSync(config + '.stpc.tmp', yaml.replace(/^enableServerPlugins:[ \t]+false/m, 'enableServerPlugins: true'), { mode: 0o600 });
    renameSync(config + '.stpc.tmp', config);
}
console.log('安装完成，请重启酒馆。', target);
