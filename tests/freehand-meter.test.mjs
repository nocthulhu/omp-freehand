import assert from "node:assert/strict";
import test from "node:test";
import freehand from "../src/core.ts";
import { text, call, usage, host } from "./helpers/freehand-host.mjs";

test("meter: one neutral line per turn via tool_result additionalContext; cues off removes policy", async (t) => {
  const h = await host(t, {
    config: {
      customPresets: "quiet=freehand-core+memoryMode:native+cues:off",
      agents: "main=quiet",
      telemetryInterval: 3,
    },
  });
  assert(h.selection.includes("freehand_context"));
  const p = await h.prep();
  assert(!p.systemPrompt.some((b) => /Freehand is optional/.test(b)));
  assert(!p.systemPrompt.some((b) => /Context hygiene is the model's job/.test(b)));
  const end = (i) =>
    h.events.turn_end(
      {
        turnIndex: i,
        message: {
          role: "assistant",
          content: [{ type: "toolCall", id: "c" + i, name: "bash", arguments: {} }],
          usage: usage(),
        },
        toolResults: [],
      },
      h.ctx,
    );
  h.events.turn_start({ turnIndex: 1 }, h.ctx);
  const r1 = await h.toolResult();
  const r2 = await h.toolResult({ toolName: "bash" });
  assert.ok(r1 && r1.additionalContext);
  assert.match(r1.additionalContext, /^\[harness\] turn 1 \| context /);
  assert.doesNotMatch(r1.additionalContext, /freehand_context|drop|shorten|no action/);
  assert.equal(r2.additionalContext, r1.additionalContext);
  await end(1);
  h.events.turn_start({ turnIndex: 2 }, h.ctx);
  assert.equal(await h.toolResult(), undefined);
  await end(2);
  h.events.turn_start({ turnIndex: 3 }, h.ctx);
  assert.equal(await h.toolResult(), undefined);
  await end(3);
  h.events.turn_start({ turnIndex: 4 }, h.ctx);
  const r4 = await h.toolResult();
  assert.match(r4.additionalContext, /^\[harness\] turn 4 \| context /);
});

test("meter: a final reply without tools delivers one meter at the next prompt", async (t) => {
  const h = await host(t, {
    config: { agents: "main=freehand-core", memoryMode: "native", telemetryInterval: 1 },
  });
  const first = await h.prep(["base"]);
  assert.equal(first.message, undefined);
  h.events.turn_start({ turnIndex: 0 }, h.ctx);
  await h.events.turn_end(
    { turnIndex: 0, message: { role: "assistant", content: [text("done")], usage: usage() }, toolResults: [] },
    h.ctx,
  );
  const next = await h.prep(["next"]);
  assert.ok(next.message);
  assert.equal(next.message.customType, "freehand-meter");
  assert.equal(next.message.display, false);
  assert.match(next.message.content, /^\[harness\] turn 1 \| context /);
  const again = await h.prep(["next"]);
  assert.equal(again.message, undefined);
});

test("meter: a tool turn that already carried the meter is not repeated", async (t) => {
  const h = await host(t, {
    config: { agents: "main=freehand-core", memoryMode: "native", telemetryInterval: 1 },
  });
  await h.prep(["base"]);
  h.events.turn_start({ turnIndex: 0 }, h.ctx);
  const r = await h.toolResult();
  assert.ok(r && r.additionalContext.startsWith("[harness] "));
  await h.events.turn_end(
    {
      turnIndex: 0,
      message: { role: "assistant", content: [call("a", "read")], usage: usage() },
      toolResults: [h.branch.find((e) => e.id === "r1").message],
    },
    h.ctx,
  );
  const next = await h.prep(["next"]);
  assert.equal(next.message, undefined);
});

test("meter: a prompt-delivered meter does not mask the next run first tool meter", async (t) => {
  const h = await host(t, {
    config: { agents: "main=freehand-core", memoryMode: "native", telemetryInterval: 1 },
  });
  await h.prep(["base"]);
  h.events.turn_start({ turnIndex: 0 }, h.ctx);
  await h.events.turn_end(
    { turnIndex: 0, message: { role: "assistant", content: [text("done")], usage: usage() }, toolResults: [] },
    h.ctx,
  );
  assert.ok((await h.prep(["next"])).message);
  const reads = h.ledgerReads;
  h.events.turn_start({ turnIndex: 0 }, h.ctx);
  const r = await h.toolResult();
  // Turns are cumulative across runs and 1-based, like FreeHand: this is the session's second turn.
  assert.ok(r && r.additionalContext.startsWith("[harness] turn 2 | "), r?.additionalContext);
  assert.ok(h.ledgerReads > reads);
});
