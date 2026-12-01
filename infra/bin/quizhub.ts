#!/usr/bin/env node
import { App, Tags } from 'aws-cdk-lib';
import { CONFIG, PROJECT_TAG } from '../lib/config';
import { FoundationStack } from '../lib/foundation-stack';

const app = new App();
Tags.of(app).add('project', PROJECT_TAG);

new FoundationStack(app, 'Foundation', {
  env: { account: CONFIG.account, region: CONFIG.region },
  config: CONFIG,
});
