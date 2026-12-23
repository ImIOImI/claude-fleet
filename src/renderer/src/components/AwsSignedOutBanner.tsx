// App-wide AWS signed-out banner with the inline AWS device flow.
import { awsSignInFlow } from '../awsSignInFlowInstance';
import { DeviceCodePanel } from './DeviceCodePanel';

export function AwsSignedOutBanner({ text }: { text: string }) {
  return (
    <div className="daemon-banner signed-out-banner aws-signed-out-banner">
      <span className="dot" aria-hidden="true" />
      <span className="signed-out-text" role="status">
        {text}
      </span>
      <DeviceCodePanel flow={awsSignInFlow} provider="aws" />
    </div>
  );
}
