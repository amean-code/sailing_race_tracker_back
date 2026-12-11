import { Body, Controller, Delete, Get, Param, Post } from '@nestjs/common';
import { ApiCookieAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CardinalMarksService } from './cardinal-marks.service';
import { CreateCardinalMarkDto } from './dto/cardinal-mark.dto';
import { AUTH_COOKIE } from '../common/constants';
import { CurrentUser, Public, Roles, SessionUser } from '../common/decorators';

@ApiTags('cardinal-marks')
@Controller('cardinal-marks')
export class CardinalMarksController {
  constructor(private readonly cardinalMarksService: CardinalMarksService) {}

  @Public()
  @Get()
  @ApiOperation({ summary: 'Haritada gösterilen kardinal işaretleri' })
  async findAll() {
    return { marks: await this.cardinalMarksService.findAll() };
  }

  @Post()
  @Roles('COMMITTEE', 'ADMIN', 'SUPER_ADMIN')
  @ApiCookieAuth(AUTH_COOKIE)
  @ApiOperation({ summary: 'Kardinal ekle' })
  async create(@Body() dto: CreateCardinalMarkDto, @CurrentUser() user: SessionUser) {
    return { mark: await this.cardinalMarksService.create(dto, user) };
  }

  @Delete(':id')
  @Roles('COMMITTEE', 'ADMIN', 'SUPER_ADMIN')
  @ApiCookieAuth(AUTH_COOKIE)
  @ApiOperation({ summary: 'Kardinal sil' })
  async remove(@Param('id') id: string) {
    return this.cardinalMarksService.remove(id);
  }
}
