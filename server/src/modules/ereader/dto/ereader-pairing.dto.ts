import { IsOptional, IsString, MaxLength, MinLength } from 'class-validator';

export class LookupEreaderPairingDto {
  @IsString()
  @MinLength(8)
  @MaxLength(16)
  code!: string;
}

export class ApproveEreaderPairingDto {
  @IsString()
  @MinLength(8)
  @MaxLength(16)
  code!: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  deviceName?: string;
}

export class DenyEreaderPairingDto {
  @IsString()
  @MinLength(8)
  @MaxLength(16)
  code!: string;
}
