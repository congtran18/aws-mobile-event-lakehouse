import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { getConfig } from '../lib/config.js';
import { IngestStack } from '../lib/stacks/ingest-stack.js';

/**
 * Builds only the ingest stack with a chosen alarm address. The shared synth helper uses the
 * stage config as written, which names no address, so the subscription path needs its own stack.
 */
function ingestTemplate(alarmEmail: string | undefined): Template {
  const app = new cdk.App();
  const config = getConfig('sandbox');
  const stack = new IngestStack(app, 'mel-sandbox-ingest-email-test', {
    prefix: 'mel-sandbox',
    stage: 'sandbox',
    ingest: alarmEmail === undefined ? config.ingest : { ...config.ingest, alarmEmail },
    deliveryStreamName: 'mel-sandbox-events',
  });
  return Template.fromStack(stack);
}

describe('ingest alarm email subscription', () => {
  // Bundling the Lambda with esbuild is slow, so each build gets a longer timeout.
  it('subscribes the configured address to the alarm topic', () => {
    const template = ingestTemplate('alarms@example.com');
    template.resourceCountIs('AWS::SNS::Subscription', 1);
    template.hasResourceProperties('AWS::SNS::Subscription', {
      Protocol: 'email',
      Endpoint: 'alarms@example.com',
    });
  }, 60_000);

  it('adds no subscription when no address is configured', () => {
    const template = ingestTemplate(undefined);
    expect(Object.keys(template.findResources('AWS::SNS::Subscription'))).toHaveLength(0);
  }, 60_000);
});
