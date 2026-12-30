/**
 * DesktopManagedPolicy - the administrator's managed policy as the desktop app reads it, at most
 * once: every desktop check needs the same answer.
 *
 * @module DesktopManagedPolicy
 */
import type { ManagedPolicyDocument } from "@t3tools/contracts/managedPolicy";
import {
  layerWindowsRegistry,
  ManagedPolicyFileError,
  readManagedPolicy,
} from "@t3tools/shared/managedPolicyFile";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Electron from "electron";

import * as DesktopEnvironment from "./DesktopEnvironment.ts";

type FoundPolicy = Effect.Success<ReturnType<typeof readManagedPolicy>>;
const isManagedPolicyFileError = Schema.is(ManagedPolicyFileError);

export class DesktopManagedPolicy extends Context.Service<
  DesktopManagedPolicy,
  {
    /** The policy on this machine, undefined without one; fails when it cannot be used. */
    readonly read: Effect.Effect<FoundPolicy, ManagedPolicyFileError>;
  }
>()("@t3tools/desktop/app/DesktopManagedPolicy") {}

// Chromium trusts the certificates the OS does, which a corporate proxy may rely on; Node does not.
// It works only once Electron is ready, and layers read the policy before that.
const layerSystemHttpClient = FetchHttpClient.layer.pipe(
  Layer.provide(
    Layer.succeed(FetchHttpClient.Fetch, async (url, init) => {
      await Electron.app.whenReady();
      return Electron.net.fetch(String(url), { ...init, cache: "no-store", credentials: "omit" });
    }),
  ),
);

// A failed dynamic import stays failed for the process. The installer may still be
// writing the unpacked binding, so give it a chance to release the file before importing.
export const waitForWindowsRegistryReader = Effect.fnUntraced(function* ({
  platform,
  isPackaged,
  appPath,
  processArch,
  path,
}: Pick<
  DesktopEnvironment.DesktopEnvironment["Service"],
  "platform" | "isPackaged" | "appPath" | "processArch" | "path"
>) {
  if (platform !== "win32" || !isPackaged || !appPath.endsWith(".asar")) return;
  const fs = yield* FileSystem.FileSystem;
  const binding = path.join(
    `${appPath}.unpacked`,
    "node_modules",
    "@yuuang",
    `ffi-rs-win32-${processArch}-msvc`,
    `ffi-rs.win32-${processArch}-msvc.node`,
  );
  // The registry read below remains authoritative, including when the wait expires.
  yield* Effect.scoped(fs.open(binding)).pipe(
    Effect.retry({ schedule: Schedule.spaced("100 millis"), times: 20 }),
    Effect.ignore,
  );
});

export const layer = Layer.effect(
  DesktopManagedPolicy,
  Effect.gen(function* () {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const read = yield* Effect.cached(
      waitForWindowsRegistryReader(environment).pipe(
        Effect.andThen(readManagedPolicy(environment.platform)),
        Effect.provideContext(
          yield* Effect.context<Effect.Services<ReturnType<typeof readManagedPolicy>>>(),
        ),
      ),
    );
    return DesktopManagedPolicy.of({ read });
  }),
).pipe(Layer.provide([layerWindowsRegistry(() => import("ffi-rs")), layerSystemHttpClient]));

/** A machine with `policy` deployed, one whose policy cannot be used, or none. */
export const layerTest = (policy?: ManagedPolicyDocument | ManagedPolicyFileError) =>
  Layer.succeed(
    DesktopManagedPolicy,
    DesktopManagedPolicy.of({
      read:
        policy === undefined
          ? Effect.undefined
          : isManagedPolicyFileError(policy)
            ? Effect.fail(policy)
            : Effect.succeed({ source: "/test/policy.json", document: policy }),
    }),
  );
