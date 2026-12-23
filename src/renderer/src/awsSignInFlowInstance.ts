// The AWS sign-in flow shared by the AWS signed-out banner and the rail's AWS section.
import { createSignInFlow } from './signInFlow';

export const awsSignInFlow = createSignInFlow({
  start: () => window.api.aws.signInStart(),
  poll: () => window.api.aws.signInPoll(),
  cancel: async () => {
    await window.api.aws.signInCancel();
  },
  now: () => Date.now(),
  setTimer: (fn, ms) => setTimeout(fn, ms),
  clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>)
});
