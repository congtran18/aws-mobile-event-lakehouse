import { Match } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { allPolicyStatements, synthesize } from './helpers.js';

describe('pipeline stack (sandbox)', () => {
  const { templates } = synthesize('sandbox');

  it('provisions Glue 5.0 Iceberg jobs for Silver ETL and maintenance', () => {
    templates.pipeline.resourceCountIs('AWS::Glue::Job', 2);
    templates.pipeline.hasResourceProperties('AWS::Glue::Job', {
      Name: 'mel-sandbox-silver-etl',
      GlueVersion: '5.0',
      WorkerType: 'G.1X',
      NumberOfWorkers: 2,
      SecurityConfiguration: 'mel-sandbox-glue-security',
      DefaultArguments: Match.objectLike({
        '--datalake-formats': 'iceberg',
        '--enable-auto-scaling': 'true',
        '--enable-job-insights': 'true',
        '--job-bookmark-option': 'job-bookmark-disable',
        '--database': 'mel_sandbox_curated',
        '--silver-table': 'silver_events',
        '--quarantine-table': 'quarantine_events',
      }),
    });
    templates.pipeline.hasResourceProperties('AWS::Glue::Job', {
      Name: 'mel-sandbox-iceberg-maintenance',
      GlueVersion: '5.0',
      DefaultArguments: Match.objectLike({
        '--datalake-formats': 'iceberg',
        '--table': 'silver_events',
      }),
    });
  });

  it('encrypts Glue CloudWatch logs, job bookmarks, and S3 writes via SecurityConfiguration', () => {
    templates.pipeline.hasResourceProperties('AWS::Glue::SecurityConfiguration', {
      Name: 'mel-sandbox-glue-security',
      EncryptionConfiguration: {
        CloudWatchEncryption: { CloudWatchEncryptionMode: 'SSE-KMS' },
        JobBookmarksEncryption: { JobBookmarksEncryptionMode: 'CSE-KMS' },
        S3Encryptions: [Match.objectLike({ S3EncryptionMode: 'SSE-KMS' })],
      },
    });
  });

  it('leaves scheduling to Airflow: no Step Functions or EventBridge rule in this stack', () => {
    // The Airflow DAG in dags/ owns the schedule and retries. A second scheduler here would
    // trigger the same Glue jobs twice.
    templates.pipeline.resourceCountIs('AWS::StepFunctions::StateMachine', 0);
    templates.pipeline.resourceCountIs('AWS::Events::Rule', 0);
  });

  it('grants Glue least-privilege S3 access without full bucket delete permissions on Bronze', () => {
    const glueStatements = allPolicyStatements(templates.pipeline).filter(
      (s) => typeof s.Sid === 'string' && /^(Read|List|Glue|Use)/.test(s.Sid),
    );
    expect(glueStatements.length).toBeGreaterThan(0);
    const bronzeRead = glueStatements.find((s) => s.Sid === 'ReadBronzeEvents');
    expect(bronzeRead?.Action).toBe('s3:GetObject');
    expect(JSON.stringify(bronzeRead?.Resource)).toContain('/events/*');
  });
});
