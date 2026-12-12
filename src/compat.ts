export function uiAvailable(ctx: any) {
  return ctx?.hasUI === true && !!ctx.ui;
}
export function compatibility(pi: any, ctx: any) {
  return {
    core:
      typeof pi?.registerTool === "function" &&
      typeof pi?.getActiveTools === "function" &&
      typeof pi?.setActiveTools === "function",
    mainAgent: ctx?.agent?.kind === "main",
    nativeUI: uiAvailable(ctx),
    notify: uiAvailable(ctx) && typeof ctx.ui.notify === "function",
    waitForIdle: typeof ctx?.waitForIdle === "function",
    agentViewEvents: typeof pi?.on === "function",
    select: uiAvailable(ctx) && typeof ctx.ui.select === "function",
    status: uiAvailable(ctx) && typeof ctx.ui.setStatus === "function",
    widget: uiAvailable(ctx) && typeof ctx.ui.setWidget === "function",
    settingsLink: "native-navigation",
    nativeLedger: typeof ctx?.sessionManager?.getUsageStatistics === "function",
    contextEstimate: typeof ctx?.getContextUsage === "function",
    modelQuery: typeof ctx?.models?.list === "function",
  };
}
