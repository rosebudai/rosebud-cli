import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "node:http";
import { once } from "node:events";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";

const accountToken = `rbk_${"A".repeat(43)}`;
const pairedToken = `rbk_${"P".repeat(43)}`;
const agentToken = "G".repeat(43);
const pairedAgent = "H".repeat(43);
const gameId = randomUUID();
const code = (letter) => `rbp_${letter.repeat(32)}`;
const secrets = [accountToken, pairedToken, agentToken, pairedAgent];
const v = (n) => String(n).repeat(64);

function json(res, body, status = 200) {
  res
    .writeHead(status, { "Content-Type": "application/json" })
    .end(JSON.stringify(body));
}
const fail = (res, status, code, message) =>
  json(res, { error: { code, message } }, status);

/**
 * A fake Rosebud for pairing. `api.codes` maps each unspent code to the game it was
 * made for (null for a new game); a code works once. Mei's account holds the
 * `rosebud login`; Kai asked the connector for the codes.
 */
async function rosebud(t) {
  const api = {
    codes: new Map(),
    requests: [],
    logins: [],
    connects: [],
    publishes: [],
    releases: [],
    account: "pending",
    busyPublishes: 0,
    version: v(1),
  };
  const owner = (authorization) =>
    authorization === `Bearer ${pairedToken}`
      ? "Kai"
      : authorization === `Bearer ${accountToken}` && api.account === "active"
        ? "Mei"
        : undefined;
  const spend = (value, game) => {
    if (!api.codes.has(value) || api.codes.get(value) !== game) return false;
    api.codes.delete(value);
    return true;
  };
  const app = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const path = new URL(req.url, "http://fake").pathname;
    const auth = req.headers.authorization;
    api.requests.push(`${req.method} ${path}`);
    const body =
      chunks.length && req.headers["content-type"]?.includes("json")
        ? JSON.parse(Buffer.concat(chunks))
        : undefined;
    if (path === "/api/developer/uploads/")
      return fail(res, 503, "sync_unavailable", "off");
    if (path === "/api/v1/agent-logins/") {
      api.logins.push(body);
      if (body.pairing_code === undefined)
        return json(
          res,
          {
            login_id: randomUUID(),
            token: accountToken,
            approval_url: `https://example.invalid/connect/assets#${"S".repeat(43)}`,
            status: "pending",
            expires_at: "2030-01-01T00:30:00Z",
          },
          201,
        );
      if (!spend(body.pairing_code, null))
        return json(
          res,
          { detail: "This pairing code has expired.", code: "invalid_code" },
          400,
        );
      return json(
        res,
        {
          login_id: randomUUID(),
          token: pairedToken,
          status: "active",
          expires_at: "2031-01-01T00:00:00Z",
          scopes: ["games:write"],
        },
        201,
      );
    }
    if (path === "/api/v1/agent-logins/current/") {
      const who = owner(auth);
      if (!who && auth !== `Bearer ${accountToken}`)
        return json(
          res,
          { detail: "Invalid token.", code: "invalid_token" },
          401,
        );
      return json(res, {
        login_id: randomUUID(),
        status: who ? "active" : api.account,
        expires_at: "2031-01-01T00:00:00Z",
        scopes:
          who === "Kai" ? ["games:write"] : ["games:write", "assets:read"],
        account: who ? { display_name: who } : null,
      });
    }
    if (path === "/api/developer/projects/import/") {
      api.publishes.push(auth);
      if (api.busyPublishes > 0) {
        api.busyPublishes -= 1;
        return fail(res, 503, "busy", "Try again.");
      }
      const who = owner(auth);
      if (!who)
        return json(
          res,
          {
            project_id: gameId,
            play_url: "https://example.invalid/p/moss",
            claim_url: `https://example.invalid/claim#${"C".repeat(43)}`,
            claim_expires_at: "2030-01-08T12:00:00Z",
            content_version: api.version,
          },
          201,
        );
      return json(
        res,
        {
          project_id: gameId,
          play_url: "https://example.invalid/p/moss",
          editor_url: `https://example.invalid/edit/${gameId}`,
          content_version: api.version,
          claimed: true,
          owner: who,
          agent_token: agentToken,
          connection_expires_at: "2031-01-01T00:00:00Z",
        },
        201,
      );
    }
    const game = path.split("/")[4];
    if (path.endsWith("/connect/")) {
      api.connects.push(body);
      if (body.pairing_code === undefined || !spend(body.pairing_code, game))
        return json(
          res,
          { detail: "This pairing code has expired.", code: "invalid_code" },
          400,
        );
      return json(
        res,
        {
          project_id: game,
          connection_id: randomUUID(),
          agent_token: pairedAgent,
          status: "active",
          expires_at: "2031-01-01T00:00:00Z",
        },
        201,
      );
    }
    if (auth !== `Bearer ${agentToken}` && auth !== `Bearer ${pairedAgent}`)
      return fail(res, 401, "invalid_connection", "Unknown connection.");
    if (path.endsWith("/connection/"))
      return json(res, {
        project_id: game,
        connection_id: randomUUID(),
        status: "active",
        expires_at: "2031-01-01T00:00:00Z",
        content_version: api.version,
        play_url: "https://example.invalid/p/moss",
      });
    if (path.endsWith("/releases/")) {
      const form = await new Response(Buffer.concat(chunks), {
        headers: { "Content-Type": req.headers["content-type"] },
      }).formData();
      api.releases.push({ game, auth, expected: form.get("expected_version") });
      api.version = v(api.releases.length + 1);
      return json(res, {
        project_id: game,
        operation_id: form.get("operation_id"),
        content_version: api.version,
        play_url: "https://example.invalid/p/moss",
      });
    }
    return fail(res, 404, "not_found", "No such route.");
  });
  app.listen(0, "127.0.0.1");
  await once(app, "listening");
  api.origin = `http://127.0.0.1:${app.address().port}`;
  t.after(async () => {
    app.closeAllConnections();
    await new Promise((resolve) => app.close(resolve));
  });
  return api;
}

/** A workspace with credentials apart and one game folder, the CLI's working folder. */
async function workspace(t, folders = ["game"]) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "rosebud-pair-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const folder of folders) {
    await mkdir(join(root, folder));
    await writeFile(join(root, folder, "index.html"), "<h1>Moss garden</h1>");
  }
  return root;
}

/** Runs the CLI in `folder`; every output is checked for codes and tokens. */
async function cli(root, api, folder, args) {
  const child = spawn(
    process.execPath,
    [fileURLToPath(new URL("../dist/cli.js", import.meta.url)), ...args],
    {
      cwd: join(root, folder),
      env: {
        ...process.env,
        ROSEBUD_API_BASE: api.origin,
        ROSEBUD_CREDENTIALS_DIR: join(root, "credentials"),
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let stdout = "",
    stderr = "";
  child.stdout.on("data", (b) => {
    stdout += b;
  });
  child.stderr.on("data", (b) => {
    stderr += b;
  });
  const [exit] = await once(child, "close");
  for (const secret of [
    ...secrets,
    ...args.filter((a) => a.startsWith("rbp_")),
  ])
    assert.ok(
      !stdout.includes(secret) && !stderr.includes(secret),
      `a code or token was printed: ${stdout}${stderr}`,
    );
  return {
    code: exit,
    data: stdout ? JSON.parse(stdout) : undefined,
    error: stderr ? JSON.parse(stderr).error : undefined,
  };
}
const credentialFiles = async (root) =>
  (await readdir(join(root, "credentials")).catch(() => [])).filter(
    (name) => !name.endsWith(".lock"),
  );

test("publish --pair in the game's own folder signs in with only games:write and publishes there", async (t) => {
  const root = await workspace(t);
  const api = await rosebud(t);
  api.codes.set(code("a"), null);
  const published = await cli(root, api, "game", [
    "publish",
    "--directory",
    ".",
    "--pair",
    code("a"),
    "--agent-client",
    "claude-code",
  ]);
  assert.equal(published.code, 0, JSON.stringify(published.error));
  assert.deepEqual(api.logins, [
    {
      client: "claude-code",
      scopes: ["games:write"],
      pairing_code: code("a"),
    },
  ]);
  assert.deepEqual(api.publishes, [`Bearer ${pairedToken}`]);
  assert.equal(published.data.owner, "Kai");
  assert.match(published.data.next_action, /in Kai's Rosebud account/);
  assert.equal(published.data.play_url, "https://example.invalid/p/moss");
  assert.equal(
    published.data.editor_url,
    `https://example.invalid/edit/${gameId}`,
  );
  // Nothing was written into the uploaded folder; the state sits with the credentials.
  assert.deepEqual((await readdir(join(root, "game"))).sort(), ["index.html"]);
  assert.ok(published.data.state_file.startsWith(join(root, "credentials")));
  const names = await credentialFiles(root);
  assert.ok(!names.some((name) => name.startsWith("account-")));
  assert.ok(names.some((name) => name.startsWith("paired-")));
  assert.ok(names.some((name) => name.startsWith("state-")));
  // The game's connection was saved: update and status work from the same folder.
  const status = await cli(root, api, "game", ["status"]);
  assert.equal(status.code, 0, JSON.stringify(status.error));
  assert.equal(status.data.status, "active");
  await writeFile(join(root, "game", "index.html"), "<h1>Moss garden 2</h1>");
  const updated = await cli(root, api, "game", ["update", "--directory", "."]);
  assert.equal(updated.code, 0, JSON.stringify(updated.error));
  assert.deepEqual(api.releases, [
    { game: gameId, auth: `Bearer ${agentToken}`, expected: v(1) },
  ]);
});

test("a paired publish goes to the paired account while another stays signed in", async (t) => {
  const root = await workspace(t);
  const api = await rosebud(t);
  assert.equal((await cli(root, api, "game", ["login"])).code, 0);
  api.account = "active";
  const [accountFile] = await credentialFiles(root);
  const path = join(root, "credentials", accountFile);
  const before = {
    text: await readFile(path, "utf8"),
    mtime: (await stat(path)).mtimeMs,
  };
  api.codes.set(code("b"), null);
  const published = await cli(root, api, "game", [
    "publish",
    "--directory",
    ".",
    "--pair",
    code("b"),
  ]);
  assert.equal(published.code, 0, JSON.stringify(published.error));
  assert.deepEqual(api.publishes, [`Bearer ${pairedToken}`]);
  assert.equal(published.data.owner, "Kai");
  assert.equal(await readFile(path, "utf8"), before.text);
  assert.equal((await stat(path)).mtimeMs, before.mtime);
  const whoami = await cli(root, api, "game", ["whoami"]);
  assert.equal(whoami.data.account.display_name, "Mei");
});

test("a rerun after a failed paired publish reuses the sign-in without the spent code", async (t) => {
  const root = await workspace(t);
  const api = await rosebud(t);
  api.codes.set(code("c"), null);
  api.busyPublishes = 1;
  const command = ["publish", "--directory", ".", "--pair", code("c")];
  const busy = await cli(root, api, "game", command);
  assert.equal(busy.code, 3);
  assert.equal(busy.error.code, "busy");
  const rerun = await cli(root, api, "game", command);
  assert.equal(rerun.code, 0, JSON.stringify(rerun.error));
  assert.equal(api.logins.length, 1);
  assert.deepEqual(api.publishes, [
    `Bearer ${pairedToken}`,
    `Bearer ${pairedToken}`,
  ]);
});

test("another folder doesn't use the first folder's paired sign-in", async (t) => {
  const root = await workspace(t, ["game", "other"]);
  const api = await rosebud(t);
  api.codes.set(code("d"), null);
  const first = await cli(root, api, "game", [
    "publish",
    "--directory",
    ".",
    "--pair",
    code("d"),
  ]);
  assert.equal(first.code, 0, JSON.stringify(first.error));
  const second = await cli(root, api, "other", ["publish", "--directory", "."]);
  assert.equal(second.code, 0, JSON.stringify(second.error));
  assert.deepEqual(api.publishes, [`Bearer ${pairedToken}`, undefined]);
  assert.ok("claim_url" in second.data);
});

test("update --project --pair connects to that game once, then updates need no code", async (t) => {
  const root = await workspace(t);
  const api = await rosebud(t);
  api.codes.set(code("e"), gameId);
  const updated = await cli(root, api, "game", [
    "update",
    "--directory",
    ".",
    "--project",
    gameId,
    "--pair",
    code("e"),
  ]);
  assert.equal(updated.code, 0, JSON.stringify(updated.error));
  assert.deepEqual(api.connects, [
    { client: "unknown", pairing_code: code("e") },
  ]);
  assert.deepEqual(api.releases, [
    { game: gameId, auth: `Bearer ${pairedAgent}`, expected: v(1) },
  ]);
  assert.equal(api.logins.length, 0);
  assert.deepEqual((await readdir(join(root, "game"))).sort(), ["index.html"]);
  await writeFile(join(root, "game", "index.html"), "<h1>Moss garden 2</h1>");
  const again = await cli(root, api, "game", ["update", "--directory", "."]);
  assert.equal(again.code, 0, JSON.stringify(again.error));
  // A new code with a working connection is not spent.
  api.codes.set(code("f"), gameId);
  await writeFile(join(root, "game", "index.html"), "<h1>Moss garden 3</h1>");
  const paired = await cli(root, api, "game", [
    "update",
    "--directory",
    ".",
    "--project",
    gameId,
    "--pair",
    code("f"),
  ]);
  assert.equal(paired.code, 0, JSON.stringify(paired.error));
  assert.equal(api.connects.length, 1);
  assert.ok(api.codes.has(code("f")));
  assert.deepEqual(
    api.releases.map(({ expected }) => expected),
    [v(1), v(2), v(3)],
  );
});

test("an expired or spent code says to ask for a new one and saves nothing", async (t) => {
  const root = await workspace(t);
  const api = await rosebud(t);
  const published = await cli(root, api, "game", [
    "publish",
    "--directory",
    ".",
    "--pair",
    code("g"),
  ]);
  assert.equal(published.code, 3);
  assert.equal(published.error.code, "invalid_code");
  assert.equal(
    published.error.next_action,
    "This pairing code has expired or was already used. Ask the Rosebud connector for a new one (start_pairing) and run the new command.",
  );
  assert.deepEqual(api.publishes, []);
  assert.deepEqual(await credentialFiles(root), []);
  const updated = await cli(root, api, "game", [
    "update",
    "--directory",
    ".",
    "--project",
    gameId,
    "--pair",
    code("g"),
  ]);
  assert.equal(updated.code, 3);
  assert.equal(updated.error.code, "invalid_code");
  assert.deepEqual(api.releases, []);
  assert.deepEqual(await credentialFiles(root), []);
});

test("a code for another game than this state's is refused before anything is sent", async (t) => {
  const root = await workspace(t);
  const api = await rosebud(t);
  api.codes.set(code("h"), null);
  const published = await cli(root, api, "game", [
    "publish",
    "--directory",
    ".",
    "--pair",
    code("h"),
  ]);
  assert.equal(published.code, 0, JSON.stringify(published.error));
  const sent = api.requests.length;
  const other = randomUUID();
  api.codes.set(code("i"), other);
  const refused = await cli(root, api, "game", [
    "update",
    "--directory",
    ".",
    "--project",
    other,
    "--pair",
    code("i"),
  ]);
  assert.equal(refused.code, 2);
  assert.equal(refused.error.code, "project_mismatch");
  assert.equal(api.requests.length, sent);
});

test("--pair is checked before any request", async (t) => {
  const root = await workspace(t);
  const api = await rosebud(t);
  const cases = [
    [["status", "--pair", code("j")], "usage"],
    [["publish", "--directory", ".", "--pair", "rbp_short"], "pairing_code"],
    [["update", "--directory", ".", "--pair", code("j")], "project_required"],
  ];
  for (const [args, error] of cases) {
    const refused = await cli(root, api, "game", args);
    assert.equal(refused.code, 2);
    assert.equal(refused.error.code, error);
  }
  assert.deepEqual(api.requests, []);
});

test("a folder that already holds .rosebud state is still refused, not given a new state", async (t) => {
  const root = await workspace(t);
  const api = await rosebud(t);
  await mkdir(join(root, "game", ".rosebud"));
  await writeFile(
    join(root, "game", ".rosebud", "project.json"),
    JSON.stringify({
      version: 1,
      api_base_url: api.origin,
      project_id: gameId,
    }),
    { mode: 0o600 },
  );
  for (const args of [
    ["publish", "--directory", "."],
    ["update", "--directory", "."],
  ]) {
    const refused = await cli(root, api, "game", args);
    assert.equal(refused.code, 2);
    assert.equal(refused.error.code, "state_in_build");
  }
  assert.deepEqual(api.requests, []);
});

test("a folder the CLI refuses locally leaves the code unspent", async (t) => {
  const root = await workspace(t);
  const api = await rosebud(t);
  await mkdir(join(root, "game", ".git"));
  await writeFile(join(root, "game", ".git", "HEAD"), "ref: main");
  api.codes.set(code("k"), null);
  api.codes.set(code("l"), gameId);
  for (const args of [
    ["publish", "--directory", ".", "--pair", code("k")],
    ["update", "--directory", ".", "--project", gameId, "--pair", code("l")],
    [
      "publish",
      "--directory",
      "dist",
      "--thumbnail",
      "missing.png",
      "--pair",
      code("k"),
    ],
  ]) {
    if (args.includes("dist")) {
      await mkdir(join(root, "game", "dist"), { recursive: true });
      await writeFile(
        join(root, "game", "dist", "index.html"),
        "<h1>Moss</h1>",
      );
    }
    const refused = await cli(root, api, "game", args);
    assert.equal(refused.code, 2, JSON.stringify(refused.error));
    assert.equal(refused.error.outcome, "not_sent");
  }
  assert.deepEqual(api.requests, []);
  assert.equal(api.codes.size, 2);
  // The same code then works from the game's clean build folder.
  const published = await cli(root, api, "game", [
    "publish",
    "--directory",
    "dist",
    "--pair",
    code("k"),
  ]);
  assert.equal(published.code, 0, JSON.stringify(published.error));
});
