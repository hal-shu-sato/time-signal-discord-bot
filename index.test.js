const assert = require("node:assert");
const test = require("node:test");
const cron = require("node-cron");
const Discord = require("discord.js");

test("ログインせずに Client と時報の予定を組み立て、メッセージのハンドラを登録できる", async () => {
  const client = require("./index");
  try {
    assert.ok(client instanceof Discord.Client);
    assert.ok(client.listenerCount("message") > 0);
    assert.strictEqual(cron.getTasks().size, 3);
  } finally {
    client.destroy();
    await cron.shutdown();
  }
});
