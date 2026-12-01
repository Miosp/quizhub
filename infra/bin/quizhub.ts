#!/usr/bin/env node
import { App, Tags } from 'aws-cdk-lib';
import { CONFIG, PROJECT_TAG } from '../lib/config';
import { addPermanentStacks } from '../lib/permanent-stacks';

const app = new App();
Tags.of(app).add('project', PROJECT_TAG);

addPermanentStacks(app, CONFIG);
