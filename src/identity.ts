import type { ConnectorIdentity } from "jive-abstract-connector";

/**
 * Maple as an organization's server lists it: one-tap browser device sign-in via this component's
 * `deviceSignIn`, sealing both the CLI API key and the managed OTLP source token inside the component.
 */
export const mapleIdentity = {
  system: "maple",
  name: "Maple",
  signIn: {
    _tag: "Offered",
    canonicalType: "account",
    label: "Account (device sign-in)",
    description: "Sign in with your Maple account via device authorization.",
    declaration: {
      signInHost: "app.maple.dev",
      inputs: [],
      steps: [{ kind: "device-code" }, { kind: "done" }],
    },
  },
  reach: "account",
  passkeySites: [],
} as const satisfies ConnectorIdentity;
