import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const buildDir = path.resolve(root, 'build');
const releaseDir = path.resolve(root, 'release');
const isWin = process.platform === 'win32';
const exeName = isWin ? 'relaydesk.exe' : 'relaydesk';
const exePath = path.resolve(releaseDir, exeName);
const blobPath = path.resolve(buildDir, 'sea-prep.blob');
const seaConfigPath = path.resolve(buildDir, 'sea-config.json');

const viteBin = path.resolve(root, 'node_modules', 'vite', 'bin', 'vite.js');
const esbuildBin = path.resolve(root, 'node_modules', 'esbuild', 'bin', 'esbuild');

function resolveNpmCli() {
  if (process.env.npm_execpath && fs.existsSync(process.env.npm_execpath)) {
    return process.env.npm_execpath;
  }
  const candidates = [
    path.resolve(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.resolve(path.dirname(process.execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error('Could not locate npm-cli.js. Run this script via "npm run build:exe".');
}

function run(cmd, args) {
  execFileSync(cmd, args, { stdio: 'inherit', cwd: root });
}

function runNode(scriptPath, args = []) {
  run(process.execPath, [scriptPath, ...args]);
}

fs.mkdirSync(buildDir, { recursive: true });
fs.mkdirSync(releaseDir, { recursive: true });

console.log('1/5 Building frontend (dist/)...');
runNode(viteBin, ['build']);

console.log('2/5 Bundling server (build/server.cjs)...');
runNode(esbuildBin, [
  'server.ts',
  '--bundle',
  '--platform=node',
  '--format=cjs',
  '--target=node22',
  '--outfile=build/server.cjs',
  '--external:vite',
]);

console.log('3/5 Generating Node.js SEA blob...');
fs.writeFileSync(
  seaConfigPath,
  JSON.stringify(
    {
      main: 'build/server.cjs',
      output: 'build/sea-prep.blob',
      disableExperimentalSEAWarning: true,
      useSnapshot: false,
      useCodeCache: true,
    },
    null,
    2
  ),
  'utf-8'
);
run(process.execPath, ['--experimental-sea-config', seaConfigPath]);

console.log(`4/5 Packaging ${exeName}...`);
fs.copyFileSync(process.execPath, exePath);
if (!isWin) {
  fs.chmodSync(exePath, 0o755);
}

const npmCli = resolveNpmCli();
const postjectArgs = [
  'exec',
  '--yes',
  '--',
  'postject',
  exePath,
  'NODE_SEA_BLOB',
  blobPath,
  '--sentinel-fuse',
  'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2',
];
if (process.platform === 'darwin') {
  postjectArgs.push('--macho-segment-name', 'NODE_SEA');
}
runNode(npmCli, postjectArgs);

if (isWin) {
  // Switch PE subsystem from Console (3) to GUI (2) so relaydesk.exe runs without a console window.
  const fd = fs.openSync(exePath, 'r+');
  try {
    const dosHeader = Buffer.alloc(64);
    fs.readSync(fd, dosHeader, 0, 64, 0);
    if (dosHeader.readUInt16LE(0) !== 0x5a4d) {
      throw new Error('Invalid MZ header in relaydesk.exe');
    }
    const peOffset = dosHeader.readUInt32LE(0x3c);
    const peHeader = Buffer.alloc(26);
    fs.readSync(fd, peHeader, 0, 26, peOffset);
    if (peHeader.readUInt32LE(0) !== 0x00004550) {
      throw new Error('Invalid PE signature in relaydesk.exe');
    }
    const optOffset = peOffset + 24;
    const magic = peHeader.readUInt16LE(24);
    if (magic !== 0x010b && magic !== 0x020b) {
      throw new Error('Unsupported PE optional header format');
    }
    const subsystemOffset = optOffset + 68;
    const subsystemBuf = Buffer.alloc(2);
    fs.readSync(fd, subsystemBuf, 0, 2, subsystemOffset);
    if (subsystemBuf.readUInt16LE(0) === 3) {
      subsystemBuf.writeUInt16LE(2, 0);
      fs.writeSync(fd, subsystemBuf, 0, 2, subsystemOffset);
      console.log('Switched relaydesk.exe to background mode (no console window).');
    }
  } finally {
    fs.closeSync(fd);
  }
}

if (process.platform === 'darwin') {
  run('codesign', ['--sign', '-', exePath]);
}

console.log('5/5 Copying dist/ into release/dist/...');
const releaseDist = path.resolve(releaseDir, 'dist');
fs.rmSync(releaseDist, { recursive: true, force: true });
fs.cpSync(path.resolve(root, 'dist'), releaseDist, { recursive: true });

console.log(`\nDone! Keep "${exeName}" and the "dist" folder together inside:\n  ${releaseDir}`);
console.log(`Double-click ${exeName} to run RelayDesk in the background on port 3000 (no console window).`);
