import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsLatitude, IsLongitude, IsOptional, IsString, MaxLength } from 'class-validator';

export class CreateCardinalMarkDto {
  @ApiPropertyOptional({ example: 'Karaada kardinali' })
  @IsOptional()
  @IsString()
  @MaxLength(60)
  name?: string;

  @ApiProperty({ example: 37.0255 })
  @IsLatitude()
  lat!: number;

  @ApiProperty({ example: 27.4325 })
  @IsLongitude()
  lng!: number;
}
