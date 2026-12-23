import { Module } from '@nestjs/common';

import { AuthModule } from '../auth/auth.module';
import { JobsModule } from '../jobs/jobs.module';
import { MailModule } from '../mail/mail.module';
import { RunsModule } from '../runs/runs.module';
import { WorkflowsModule } from '../workflows/workflows.module';
import { FailureEmailRecipients } from './failure-email-recipients';
import { FailureEmailSender } from './failure-email-sender';
import { FailureEmailSettingsService } from './failure-email-settings.service';
import { FailureEmailsController } from './failure-emails.controller';
import { FailureEmailsJob } from './failure-emails.job';

/** The email somebody gets when a workflow of theirs fails: the job that counts and sends, and each person's switches. */
@Module({
  imports: [AuthModule, JobsModule, MailModule, RunsModule, WorkflowsModule],
  controllers: [FailureEmailsController],
  providers: [FailureEmailRecipients, FailureEmailSender, FailureEmailSettingsService, FailureEmailsJob],
})
export class FailureEmailsModule {}
