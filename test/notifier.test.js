const test = require("node:test");
const assert = require("node:assert/strict");
const { createNotifier } = require("../notifier");

test("notifier sends Telegram sendMessage POST when token and chat ID are configured", async () => {
    const calls = [];
    const logs = [];
    const notifier = createNotifier({
        httpClient: {
            post: async (url, body, opts) => {
                calls.push({ url, body, opts });
                return { data: { ok: true } };
            }
        },
        config: {
            ENABLE_TELEGRAM: true,
            TELEGRAM_BOT_TOKEN: "12345:SECRET_TOK",
            TELEGRAM_CHAT_ID: "987654",
            TELEGRAM_TIMEOUT_MS: 3000
        },
        logFn: msg => logs.push(msg),
        errFn: msg => { throw new Error(`Unexpected error log: ${msg}`); }
    });

    await notifier.sendAlert("Test trade alert");
    await notifier.flushAlerts();

    assert.equal(logs.length, 1);
    assert.ok(logs[0].includes("Test trade alert"));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "https://api.telegram.org/bot12345:SECRET_TOK/sendMessage");
    assert.deepEqual(calls[0].body, { chat_id: "987654", text: "Test trade alert" });
    assert.equal(calls[0].opts.timeout, 3000);
});

test("notifier skips Telegram HTTP call when disabled or credentials are missing", async () => {
    let postCount = 0;
    const notifier = createNotifier({
        httpClient: { post: async () => { postCount++; } },
        config: {
            ENABLE_TELEGRAM: false,
            TELEGRAM_BOT_TOKEN: "12345:SECRET_TOK",
            TELEGRAM_CHAT_ID: "987654"
        },
        logFn: () => {}
    });

    const res1 = notifier.sendAlert("Disabled alert");
    const res2 = notifier.sendAlert("Missing token", { ENABLE_TELEGRAM: true, TELEGRAM_BOT_TOKEN: "" });
    assert.equal(res1, null);
    assert.equal(res2, null);
    assert.equal(postCount, 0);
});

test("notifier catches Telegram HTTP failures gracefully and redacts token from errors", async () => {
    const errors = [];
    const notifier = createNotifier({
        httpClient: {
            post: async () => {
                throw new Error("connect failed for https://api.telegram.org/bot12345:SECRET_TOK/sendMessage");
            }
        },
        config: {
            ENABLE_TELEGRAM: true,
            TELEGRAM_BOT_TOKEN: "12345:SECRET_TOK",
            TELEGRAM_CHAT_ID: "987654"
        },
        logFn: () => {},
        errFn: msg => errors.push(msg)
    });

    await notifier.sendAlert("Alert during outage");
    await notifier.flushAlerts();

    assert.equal(errors.length, 1);
    assert.ok(!errors[0].includes("12345:SECRET_TOK"), "Bot token must never appear in error logs");
    assert.ok(errors[0].includes("[REDACTED]"));
});
