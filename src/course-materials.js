import { readFile } from 'node:fs/promises';
import { documentId } from './document-library.js';

const courseFiles = {
  'human-edge': ['Human_Edge_Course_Notes.md', 'Human_Edge_RAG_Passages.jsonl'],
  'data-paradox': ['Data_Paradox_Course_Notes.md', 'Data_Paradox_RAG_Passages.jsonl'],
  'digital-age': ['Digital_Transformation_Course_Notes.md', 'Digital_Transformation_RAG_Passages.jsonl'],
};

export async function loadCourseMaterials() {
  const materials = await Promise.all(Object.entries(courseFiles).map(async ([course, filenames]) => {
    const files = await Promise.all(filenames.map(async filename => {
      const bytes = await readFile(new URL(`../course-materials/${filename}`, import.meta.url));
      return { id: documentId(filename, bytes), filename, bytes, size: bytes.length, test_issue: null, provided: true };
    }));
    return [course, files];
  }));
  return Object.fromEntries(materials);
}
