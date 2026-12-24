import { Module } from '@nestjs/common';

import { AuthModule } from '../auth/auth.module';
import { JobsModule } from '../jobs/jobs.module';
import { MailModule } from '../mail/mail.module';
import { RunsModule } from '../runs/runs.module';
import { TriggerSignalsModule } from '../triggers/trigger-signals.module';
import { WorkflowsModule } from '../workflows/workflows.module';
import { FailureEmailRecipients } from './failure-email-recipients';
import { FailureEmailSender } from './failure-email-sender';
import { FailureEmailSettingsService } from './failure-email-settings.service';
import { FailureEmailsController } from './failure-emails.controller';
import { FailureEmailsJob } from './failure-emails.job';
import { TriggerTroubleWatch } from './trigger-trouble-watch';

/** The email somebody gets when a workflow of theirs fails or its trigger stops working: the job that counts and sends, and each person's switches. */
@Module({
  imports: [AuthModule, JobsModule, MailModule, RunsModule, TriggerSignalsModule, WorkflowsModule],
  controllers: [FailureEmailsController],
  providers: [
    FailureEmailRecipients,
    FailureEmailSender,
    FailureEmailSettingsService,
    FailureEmailsJob,
    TriggerTroubleWatch,
  ],
})
export class FailureEmailsModule {}
