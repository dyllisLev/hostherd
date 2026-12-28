import { readFile, writeFile, mkdir, copyFile, mkdtemp, rm } from 'node:fs/promises';
import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
// The agent has its own version, raised only when agent code changes, so a
// central-only release does not offer every server an identical update.
const agentVersion = /^var version = "([^"]+)"$/m.exec(await readFile(path.join(root, 'agent/cmd/hostherd/main.go'), 'utf8'))?.[1];
const version = process.env.RELEASE_VERSION ?? agentVersion;
// Agents and the install scripts use only each artifact URL's file name and
// download it from the central they talk to, so the base address is a placeholder.
const publicUrl = 'https://hostherd.invalid';
const output = path.resolve(process.env.RELEASE_DIR ?? path.join(root, 'releases'));
if (!process.env.SIGNING_KEY_FILE) throw new Error('Set SIGNING_KEY_FILE to the private Ed25519 release key file');
if (!version || !/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(version)) throw new Error('Invalid release version');
const key = createPrivateKey(await readFile(process.env.SIGNING_KEY_FILE));
if (key.asymmetricKeyType !== 'ed25519') throw new Error('The release signing key must be Ed25519');
// macOS keeps a privacy permission across updates only when every release has the
// same bundle identifier and signing certificate. A forgotten certificate would
// silently make users grant everything again, so going without is explicit.
const macCertificate = process.env.MACOS_SIGNING_FILE;
if (!macCertificate && process.env.MACOS_ADHOC_SIGNING !== '1') {
  throw new Error('Set MACOS_SIGNING_FILE to the PEM file with the macOS signing key and certificate (see docs/operations.md, "Building your own image"), or MACOS_ADHOC_SIGNING=1 to build macOS agents that lose their privacy permissions on every update');
}
await mkdir(output, { recursive: true });

function rcodesign(...args) {
  const result = spawnSync(process.env.RCODESIGN ?? 'rcodesign', args, { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`rcodesign ${args[0]} failed: ${result.error?.message ?? result.stderr}`);
  return result.stdout;
}

// Signs a macOS executable as the main program of Hostherd.app. The agent puts
// the other two files of that bundle next to it (agent/internal/install/macapp.go),
// so the release is still one executable, which older agents can install.
async function signMacExecutable(file) {
  const work = await mkdtemp(path.join(tmpdir(), 'hostherd-app-'));
  try {
    const source = path.join(root, 'agent/internal/install/macapp');
    const contents = path.join(work, 'Hostherd.app/Contents');
    const executable = path.join(contents, 'MacOS/hostherd');
    await mkdir(path.dirname(executable), { recursive: true });
    await copyFile(path.join(source, 'Info.plist'), path.join(contents, 'Info.plist'));
    await copyFile(file, executable);
    rcodesign('sign', '--timestamp-url', 'none', ...(macCertificate ? ['--pem-file', macCertificate] : []), path.join(work, 'Hostherd.app'));
    if (!(await readFile(path.join(contents, '_CodeSignature/CodeResources'))).equals(await readFile(path.join(source, 'CodeResources')))) {
      throw new Error('The sealed resources differ from agent/internal/install/macapp/CodeResources');
    }
    if (macCertificate && !/designated\(3\): 0: \(identifier "io\.hostherd\.app"\) and \(certificate (root|leaf) = H"[0-9a-f]{40}"\);/.test(rcodesign('print-signature-info', executable))) {
      throw new Error('The macOS signature has no designated requirement bound to the certificate');
    }
    await copyFile(executable, file);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

const artifacts = {};
for (const os of ['linux', 'darwin', 'windows']) {
  for (const arch of ['amd64', 'arm64']) {
    const name = `hostherd-${os}-${arch}${os === 'windows' ? '.exe' : ''}`;
    const build = spawnSync(process.env.GO_BINARY ?? 'go', ['build', '-trimpath', '-ldflags', `-s -w -X main.version=${version}`, '-o', path.join(output, name), './cmd/hostherd'], {
      cwd: path.join(root, 'agent'), env: { ...process.env, CGO_ENABLED: '0', GOOS: os, GOARCH: arch }, stdio: 'inherit'
    });
    if (build.status !== 0) throw new Error(`Go build failed for ${os}-${arch}: ${build.error?.message ?? build.status}`);
    if (os === 'darwin') await signMacExecutable(path.join(output, name));
    const bytes = await readFile(path.join(output, name));
    artifacts[`${os}-${arch}`] = { url: `${publicUrl}/downloads/${name}`, sha256: createHash('sha256').update(bytes).digest('hex') };
  }
}
const payload = Buffer.from(JSON.stringify({ version, protocol: 1, artifacts }));
await writeFile(path.join(output, 'manifest.json'), JSON.stringify({ payload: payload.toString('base64'), signature: sign(null, payload, key).toString('base64') }) + '\n');
await writeFile(path.join(output, 'release.pub'), createPublicKey(key).export({ format: 'pem', type: 'spki' }));
await copyFile(path.join(root, 'agent/install.sh'), path.join(output, 'install.sh'));
await copyFile(path.join(root, 'agent/install.ps1'), path.join(output, 'install.ps1'));
if (!macCertificate) console.warn('WARNING: macOS agents are signed ad hoc; macOS asks for their privacy permissions again after every update');
console.log(`Built signed Hostherd ${version} release: ${output}`);
