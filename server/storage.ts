import type { ExtractionResult } from "@shared/schema";
import { randomUUID } from "crypto";

export interface IStorage {
  saveExtraction(result: ExtractionResult): Promise<string>;
  getExtraction(id: string): Promise<ExtractionResult | undefined>;
}

export class MemStorage implements IStorage {
  private extractions: Map<string, ExtractionResult>;

  constructor() {
    this.extractions = new Map();
  }

  async saveExtraction(result: ExtractionResult): Promise<string> {
    const id = randomUUID();
    this.extractions.set(id, result);
    return id;
  }

  async getExtraction(id: string): Promise<ExtractionResult | undefined> {
    return this.extractions.get(id);
  }
}

export const storage = new MemStorage();
