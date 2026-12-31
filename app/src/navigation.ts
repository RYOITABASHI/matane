export type NavigationTarget = string | {
  pathname: string;
  params?: Record<string, string>;
};

export type NavigationRouter = {
  push: (target: NavigationTarget) => void;
  replace: (target: NavigationTarget) => void;
  back: () => void;
  dismissTo: (target: NavigationTarget) => void;
  canGoBack: () => boolean;
};

let navigationRouter: NavigationRouter | undefined;
let navigationReady = false;
const pendingNavigation: (() => void)[] = [];

export function setNavigationRouter(router: NavigationRouter) {
  navigationRouter = router;
  flushNavigation();
}

export function setNavigationReady(ready: boolean) {
  navigationReady = ready;
  flushNavigation();
}

function unavailableRouterError(cause: unknown): boolean {
  return String(cause).includes('imperative router is unavailable');
}

function runAction(action: () => void) {
  try {
    action();
  } catch (cause) {
    if (unavailableRouterError(cause)) {
      navigationReady = false;
      pendingNavigation.unshift(action);
    }
    // Navigation is best effort: navigation failures must not turn a successful save into an error.
  }
}

function flushNavigation() {
  if (!navigationReady || !navigationRouter) return;
  while (navigationReady && pendingNavigation.length) runAction(pendingNavigation.shift()!);
}

function runOrQueue(action: (router: NavigationRouter) => void) {
  const call = () => {
    if (navigationRouter) action(navigationRouter);
  };
  if (navigationReady && navigationRouter) runAction(call);
  else pendingNavigation.push(call);
}

export const navigation = {
  push(target: NavigationTarget) { runOrQueue(router => router.push(target)); },
  replace(target: NavigationTarget) { runOrQueue(router => router.replace(target)); },
  back() { runOrQueue(router => router.back()); },
  dismissTo(target: NavigationTarget) { runOrQueue(router => router.dismissTo(target)); },
  canGoBack() {
    if (!navigationReady || !navigationRouter) return false;
    try {
      return navigationRouter.canGoBack();
    } catch (cause) {
      if (unavailableRouterError(cause)) navigationReady = false;
      return false;
    }
  },
};
