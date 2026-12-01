import { Type } from "class-transformer";
import { ArrayMaxSize, IsArray, IsBoolean, IsIn, IsInt, IsObject, IsOptional, IsString, IsUUID, MaxLength, Min, ValidateNested } from "class-validator";

/** The BookStack address and API token. On a change the secret may be left out to keep the one already saved. */
export class SaveBookstackConnectionDto {
    @IsString() @MaxLength(500)
    baseUrl!: string;

    @IsOptional() @IsString() @MaxLength(200)
    tokenId?: string;

    @IsOptional() @IsString() @MaxLength(400)
    tokenSecret?: string;

    @IsOptional() @IsBoolean()
    allowLan?: boolean;
}

/** Test with what is typed in (nothing is saved), or with the saved connection when everything is left out. */
export class TestBookstackConnectionDto {
    @IsOptional() @IsString() @MaxLength(500)
    baseUrl?: string;

    @IsOptional() @IsString() @MaxLength(200)
    tokenId?: string;

    @IsOptional() @IsString() @MaxLength(400)
    tokenSecret?: string;

    @IsOptional() @IsBoolean()
    allowLan?: boolean;
}

export class BookstackSelectionDto {
    @IsOptional() @IsArray() @ArrayMaxSize(2000) @IsInt({ each: true }) @Min(1, { each: true })
    books?: number[];

    @IsOptional() @IsArray() @ArrayMaxSize(5000) @IsInt({ each: true }) @Min(1, { each: true })
    chapters?: number[];

    @IsOptional() @IsArray() @ArrayMaxSize(20000) @IsInt({ each: true }) @Min(1, { each: true })
    pages?: number[];
}

export class BookstackMappingDto {
    /** category: one category per book. single: everything into singleCategoryId. none: no category. */
    @IsOptional() @IsIn(["category", "single", "none"])
    books?: "category" | "single" | "none";

    @IsOptional() @IsUUID()
    singleCategoryId?: string;

    /** tag: the chapter's name becomes a tag. subcategory: a category named "Book / Chapter". none: the chapter is not kept. */
    @IsOptional() @IsIn(["tag", "subcategory", "none"])
    chapters?: "tag" | "subcategory" | "none";
}

export class StartBookstackImportDto {
    @IsObject() @ValidateNested() @Type(() => BookstackSelectionDto)
    selection!: BookstackSelectionDto;

    @IsOptional() @IsObject() @ValidateNested() @Type(() => BookstackMappingDto)
    mapping?: BookstackMappingDto;

    /** The status new articles get. Imported articles are never visible to customers. */
    @IsOptional() @IsIn(["draft", "published"])
    status?: "draft" | "published";

    /** When an article was edited here after it was imported: replace it with BookStack's page anyway (the old text stays in its history). */
    @IsOptional() @IsBoolean()
    overwriteLocalEdits?: boolean;

    /** Read and plan everything, change nothing. */
    @IsOptional() @IsBoolean()
    dryRun?: boolean;

    @IsOptional() @IsBoolean()
    downloadImages?: boolean;
}
