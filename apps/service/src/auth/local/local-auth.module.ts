import { Module } from '@nestjs/common';

import { OrgsModule } from '../../orgs/orgs.module';
import { AuthModule } from '../auth.module';
import { AdmissionService } from './admission.service';
import { LocalAuthController } from './local-auth.controller';
import { LocalAuthService } from './local-auth.service';

/**
 * Registration and login live here rather than in AuthModule: they need the org invite path, and
 * OrgsModule already imports AuthModule. Sessions themselves stay in AuthModule, whose guard reads them.
 */
@Module({
  imports: [AuthModule, OrgsModule],
  controllers: [LocalAuthController],
  providers: [LocalAuthService, AdmissionService],
  exports: [AdmissionService],
})
export class LocalAuthModule {}
