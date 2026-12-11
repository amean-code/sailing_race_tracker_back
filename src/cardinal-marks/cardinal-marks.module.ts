import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { CardinalMark } from '../entities/cardinal-mark.entity';
import { CardinalMarksController } from './cardinal-marks.controller';
import { CardinalMarksService } from './cardinal-marks.service';

@Module({
  imports: [TypeOrmModule.forFeature([CardinalMark])],
  controllers: [CardinalMarksController],
  providers: [CardinalMarksService],
})
export class CardinalMarksModule {}
