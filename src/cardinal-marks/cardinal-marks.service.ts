import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { CardinalMark } from '../entities/cardinal-mark.entity';
import { CreateCardinalMarkDto } from './dto/cardinal-mark.dto';
import { SessionUser } from '../common/decorators';

@Injectable()
export class CardinalMarksService {
  constructor(
    @InjectRepository(CardinalMark)
    private readonly marksRepo: Repository<CardinalMark>,
  ) {}

  serialize(row: CardinalMark) {
    return {
      id: row.id,
      name: row.name,
      lat: row.lat,
      lng: row.lng,
      createdAt: row.createdAt?.toISOString?.() ?? row.createdAt,
    };
  }

  async findAll() {
    const rows = await this.marksRepo.find({ order: { createdAt: 'ASC' } });
    return rows.map((row) => this.serialize(row));
  }

  async create(dto: CreateCardinalMarkDto, user?: SessionUser) {
    const row = this.marksRepo.create({
      name: String(dto.name ?? '').trim(),
      lat: Number(dto.lat),
      lng: Number(dto.lng),
      createdById: user?.sub ?? null,
    });
    return this.serialize(await this.marksRepo.save(row));
  }

  async remove(id: string) {
    const result = await this.marksRepo.delete({ id });
    if (!result.affected) throw new NotFoundException('Kardinal bulunamadı.');
    return { id };
  }
}
