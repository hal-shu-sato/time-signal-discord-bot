const assert = require("node:assert");
const dgram = require("node:dgram");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const https = require("node:https");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const tls = require("node:tls");
const { after, before, describe, it } = require("node:test");

// 本物の Discord に本物のトークンで出ていかないよう、ループバック以外への TCP と UDP の一切を止めて落とす
const leaks = [];
const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost"]);
const remoteHost = ([first, second]) => {
  const options = Array.isArray(first) ? first[0] : first;
  if (typeof options === "object") {
    return options.path ? undefined : (options.host ?? "localhost");
  }
  if (typeof options === "string" && Number.isNaN(Number(options))) {
    return undefined;
  }
  return typeof second === "string" ? second : "localhost";
};
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const host = remoteHost(args);
  if (host !== undefined && !LOOPBACK.has(host)) {
    leaks.push(`TCP ${host}`);
    throw new Error(`テストからループバック以外へ接続しようとした: ${host}`);
  }
  return connect.apply(this, args);
};
dgram.createSocket = () => {
  leaks.push("UDP");
  throw new Error("テストから UDP を使おうとした");
};
after(() => assert.deepStrictEqual(leaks, []));

process.env.PREFIX = "!";
const cron = require("node-cron");
const Discord = require("discord.js");
const { OpusEncoder } = require("@discordjs/opus");

const BOT = { id: "100", username: "bot", discriminator: "0001", bot: true };
const ALICE = { id: "400", username: "alice", discriminator: "0002" };
const GUILD = "200";
const TEXT = "300";
const VOICE = "301";
const P = Discord.Permissions.FLAGS;

// discord.js v12 の REST は https.Agent 固定で http の URL を受け付けないので、偽の REST も https にする
const certificate = (() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fake-discord-"));
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-subj",
      "/CN=127.0.0.1",
      "-addext",
      "subjectAltName=IP:127.0.0.1",
      "-days",
      "1",
      "-keyout",
      path.join(dir, "key.pem"),
      "-out",
      path.join(dir, "cert.pem"),
    ],
    { stdio: "ignore" },
  );
  return {
    key: fs.readFileSync(path.join(dir, "key.pem")),
    cert: fs.readFileSync(path.join(dir, "cert.pem"), "utf8"),
  };
})();
tls.setDefaultCACertificates([certificate.cert]);

const startFakeRest = async () => {
  const posts = [];
  const server = https.createServer(certificate, (req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      const channel = req.url.match(/\/channels\/(\d+)\/messages$/)?.[1];
      if (req.method !== "POST" || !channel) {
        res.statusCode = 404;
        res.end(JSON.stringify({ message: "Unknown", code: 0 }));
        return;
      }
      const { content } = JSON.parse(body);
      posts.push({ channel, content });
      res.end(
        JSON.stringify({
          id: String(1000 + posts.length),
          channel_id: channel,
          guild_id: GUILD,
          author: BOT,
          content,
          timestamp: new Date().toISOString(),
          type: 0,
          attachments: [],
          embeds: [],
          mentions: [],
          mention_roles: [],
          pinned: false,
          tts: false,
        }),
      );
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    server,
    posts,
    url: `https://127.0.0.1:${server.address().port}/api`,
  };
};

const waitFor = async (condition, ms = 5000) => {
  const deadline = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("待っても条件を満たさなかった");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};

// Gateway には WebSocket でつながず、Discord から届くはずのイベントを discord.js にそのまま渡す
const startBot = async (everyonePermissions) => {
  const rest = await startFakeRest();
  delete require.cache[require.resolve("./index")];
  const client = require("./index");
  client.options.http.api = rest.url;
  client.token = "not-a-real-token";
  client.ws.status = Discord.Constants.Status.READY;
  const receive = (t, d) =>
    client.ws.handlePacket({ t, d }, { id: 0, checkReady() {} });
  const joinedAt = new Date().toISOString();

  receive("READY", { user: BOT, guilds: [] });
  receive("GUILD_CREATE", {
    id: GUILD,
    name: "guild",
    owner_id: "999",
    roles: [
      {
        id: GUILD,
        name: "@everyone",
        permissions: everyonePermissions,
        position: 0,
      },
    ],
    channels: [
      {
        id: TEXT,
        type: 0,
        name: "general",
        position: 0,
        permission_overwrites: [],
      },
      {
        id: VOICE,
        type: 2,
        name: "VC",
        position: 1,
        bitrate: 64000,
        user_limit: 0,
        permission_overwrites: [],
      },
    ],
    members: [
      { user: BOT, roles: [], joined_at: joinedAt },
      { user: ALICE, roles: [], joined_at: joinedAt },
    ],
    voice_states: [
      {
        user_id: ALICE.id,
        channel_id: VOICE,
        session_id: "session",
        deaf: false,
        mute: false,
        self_deaf: false,
        self_mute: false,
        suppress: false,
      },
    ],
  });

  let messageId = 0;
  const say = async (content) => {
    const before = rest.posts.length;
    receive("MESSAGE_CREATE", {
      id: String(++messageId),
      channel_id: TEXT,
      guild_id: GUILD,
      author: ALICE,
      member: { roles: [], joined_at: joinedAt },
      content,
      timestamp: new Date().toISOString(),
      type: 0,
      attachments: [],
      embeds: [],
      mentions: [],
      mention_roles: [],
      pinned: false,
      tts: false,
    });
    await waitFor(() => rest.posts.length > before);
    return rest.posts.at(-1);
  };

  const stop = async () => {
    client.destroy();
    await cron.shutdown();
    rest.server.close();
  };
  return { client, rest, say, stop };
};

const pad = (n) => String(n).padStart(2, "0");
// 東京は UTC との差が整数時間なので、分と秒は UTC で読んでも同じ
const hourlySchedule = () =>
  new Map(
    [...cron.getTasks().values()].map((task) => {
      const [next, afterNext] = task.getNextRuns(2);
      const every = (afterNext - next) / 60_000;
      const at = `${pad(next.getUTCMinutes())}:${pad(next.getUTCSeconds())}`;
      return [`${every} 分ごと ${at}`, task];
    }),
  );

describe("ボイスチャンネルに入れる人が使うとき", () => {
  let bot;
  let schedule;
  const opusPackets = [];
  let joins = 0;
  let leaves = 0;

  before(async () => {
    bot = await startBot(
      P.VIEW_CHANNEL | P.SEND_MESSAGES | P.CONNECT | P.SPEAK,
    );
    // 本物の入室は Gateway の voice state と音声 UDP が要るので、接続だけを受け取った音声を数えるものに替える
    bot.client.channels.cache.get(VOICE).join = async () => {
      joins++;
      return {
        play: (broadcast) =>
          broadcast.add({ _write: (packet) => opusPackets.push(packet) }),
        disconnect: () => leaves++,
      };
    };
  });
  after(() => bot?.stop());

  it("!ping に pong と返す", async () => {
    assert.deepStrictEqual(await bot.say("!ping"), {
      channel: TEXT,
      content: `<@${ALICE.id}>, pong`,
    });
  });

  it("!start で今いるボイスチャンネルを時報の対象にする", async () => {
    assert.deepStrictEqual(await bot.say("!start"), {
      channel: TEXT,
      content: `<@${ALICE.id}>, Successful in setting time signals.`,
    });
  });

  it("毎時 59:50 に入室、59:57 に時報を流す、00:00 に投稿する、の 3 つを予定している", () => {
    schedule = hourlySchedule();
    assert.deepStrictEqual([...schedule.keys()].sort(), [
      "60 分ごと 00:00",
      "60 分ごと 59:50",
      "60 分ごと 59:57",
    ]);
  });

  it("59:50 に対象のボイスチャンネルへ入る", async () => {
    await schedule.get("60 分ごと 59:50").execute();
    await waitFor(() => joins === 1);
  });

  it("59:57 に時報の音を同梱の ffmpeg と @discordjs/opus で流し、流し終えたら出る", async () => {
    // PATH 上の ffmpeg や別の opus 実装に逃げると、Dependabot が上げた依存を通らずに通ってしまう
    const prism = require(
      require.resolve("prism-media", {
        paths: [require.resolve("discord.js")],
      }),
    );
    assert.strictEqual(
      prism.FFmpeg.getInfo(true).command,
      require("ffmpeg-static"),
    );
    assert.ok(
      new prism.opus.Encoder({ channels: 2, rate: 48000, frameSize: 960 })
        .encoder instanceof OpusEncoder,
    );

    await schedule.get("60 分ごと 59:57").execute();
    await waitFor(() => leaves === 1, 20_000);

    // audio/Zihou01-4.mp3 は約 8.15 秒で、opus は 20ms ごとに 1 パケット
    assert.ok(
      opusPackets.length > 350 && opusPackets.length < 450,
      `opus パケット数 ${opusPackets.length}`,
    );
    const decoder = new OpusEncoder(48000, 2);
    const peak = Math.max(
      ...opusPackets.map((packet) => {
        const pcm = decoder.decode(packet);
        return Math.max(
          ...new Int16Array(pcm.buffer, pcm.byteOffset, pcm.length / 2).map(
            Math.abs,
          ),
        );
      }),
    );
    assert.ok(peak > 1000, `無音になっている（ピーク ${peak}）`);
  });

  it("00:00 にテキストチャンネルへ今の時刻を投稿する", async () => {
    const before = bot.rest.posts.length;
    await schedule.get("60 分ごと 00:00").execute();
    await waitFor(() => bot.rest.posts.length > before);
    const post = bot.rest.posts.at(-1);
    assert.strictEqual(post.channel, TEXT);
    assert.match(
      post.content,
      /^It is \d+:00 now!\nSignal sound: Otologic \( https:\/\/otologic\.jp \)$/,
    );
  });

  it("!stop で時報の対象から外し、次の 59:50 には入らない", async () => {
    assert.deepStrictEqual(await bot.say("!stop"), {
      channel: TEXT,
      content: `<@${ALICE.id}>, Successful in canceling time signals.`,
    });
    await schedule.get("60 分ごと 59:50").execute();
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.strictEqual(joins, 1);
  });
});

describe("bot に接続の権限が無いボイスチャンネルにいる人が使うとき", () => {
  let bot;
  before(async () => {
    bot = await startBot(P.VIEW_CHANNEL | P.SEND_MESSAGES | P.SPEAK);
  });
  after(() => bot?.stop());

  it("!start を断る", async () => {
    assert.deepStrictEqual(await bot.say("!start"), {
      channel: TEXT,
      content: `<@${ALICE.id}>, I cannot join your voice channel!`,
    });
  });
});
