#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { buildPlatform } from '../lib/app-builder.js';
import { parseStage } from '../lib/config.js';

/**
 * CLI entry point. The stage comes from `cdk synth -c stage=<name>` and
 * defaults to sandbox. All composition lives in lib/app-builder.ts.
 */
const app = new cdk.App();
const stage = parseStage(app.node.tryGetContext('stage') ?? 'sandbox');
buildPlatform(app, stage);
app.synth();
