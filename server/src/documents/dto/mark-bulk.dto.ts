import { ArrayMaxSize, IsArray, IsIn, IsUUID } from 'class-validator';

// Buxgalter oynasida bir nechta hujjatни BIRDAN belgilash (galichka bilan).
export class MarkBulkDto {
  @IsArray()
  @ArrayMaxSize(2000)
  @IsUUID('all', { each: true })
  documentIds!: string[];

  @IsIn(['paid', 'other', 'none'])
  kind!: 'paid' | 'other' | 'none';
}
