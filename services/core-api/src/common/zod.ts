import { BadRequestException, type PipeTransform } from "@nestjs/common";
import type { ZodType } from "zod";

/** Validates a request body with a zod schema and returns plain-language field errors. */
export class Zod<T> implements PipeTransform {
  constructor(private schema: ZodType<T>) {}
  transform(value: unknown): T {
    const r = this.schema.safeParse(value);
    if (r.success) return r.data;
    throw new BadRequestException({
      error: "invalid_request",
      message: "Some fields need fixing.",
      fields: r.error.issues.map((i) => ({ field: i.path.join("."), problem: i.message })),
    });
  }
}
