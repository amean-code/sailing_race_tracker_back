import {
  BeforeInsert,
  Column,
  CreateDateColumn,
  Entity,
  PrimaryColumn,
} from 'typeorm';
import { randomBytes } from 'crypto';

/** A fixed cardinal mark shown on every map. Not part of any course or race. */
@Entity('cardinal_marks')
export class CardinalMark {
  @PrimaryColumn('text')
  id!: string;

  @Column({ default: '' })
  name!: string;

  @Column({ type: 'double precision' })
  lat!: number;

  @Column({ type: 'double precision' })
  lng!: number;

  @Column({ name: 'created_by_id', type: 'text', nullable: true })
  createdById!: string | null;

  @CreateDateColumn({ name: 'created_at' })
  createdAt!: Date;

  @BeforeInsert()
  assignId() {
    if (!this.id) {
      this.id = randomBytes(8).toString('hex');
    }
  }
}
