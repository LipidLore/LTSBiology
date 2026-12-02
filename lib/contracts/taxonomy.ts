/**
 * Canonical LTSBiology discipline taxonomy and collections (task A02).
 * A03 turns this into SQL seed data; A04/A10/A11 read it through the database, never by copy.
 * Slugs are stable public identifiers: never rename, only add.
 */
import type { Slug } from "./types";

export interface DisciplineSeed {
  slug: Slug;
  name: string;
  parent_slug: Slug | null;
  description: string;
}

export interface CollectionSeed {
  slug: Slug;
  name: string;
  discipline_slug: Slug;
  description: string;
}

/** 28 top-level disciplines. */
const TOP: [Slug, string, string][] = [
  ["molecular-biology", "Molecular Biology", "Structure and function of DNA, RNA, proteins and their interactions."],
  ["cell-biology", "Cell Biology", "Organisation, division, signalling, trafficking and death of cells."],
  ["biochemistry", "Biochemistry", "Chemical processes and enzymology within living organisms."],
  ["genetics-genomics", "Genetics and Genomics", "Inheritance, variation, genome structure, function and evolution."],
  ["epigenetics-gene-regulation", "Epigenetics and Gene Regulation", "Chromatin, transcriptional and post-transcriptional control of gene expression."],
  ["evolutionary-biology", "Evolutionary Biology", "Mechanisms and patterns of evolution, adaptation and speciation."],
  ["ecology", "Ecology", "Interactions among organisms and their environments, populations and ecosystems."],
  ["microbiology", "Microbiology", "Bacteria, archaea, fungi and protists, including antimicrobial resistance."],
  ["virology", "Virology", "Biology, evolution and host interactions of viruses."],
  ["immunology", "Immunology", "Innate and adaptive immunity, tolerance and immune dysregulation."],
  ["neuroscience", "Neuroscience", "Nervous system development, function, computation and disease."],
  ["developmental-biology", "Developmental Biology", "Embryogenesis, pattern formation, morphogenesis and growth."],
  ["structural-biology", "Structural Biology", "Three-dimensional structure and dynamics of biomolecules, including protein folding."],
  ["bioinformatics-computational-biology", "Bioinformatics and Computational Biology", "Algorithms, models and data analysis for biological questions."],
  ["systems-biology", "Systems Biology", "Network-level and quantitative understanding of biological systems."],
  ["synthetic-biology", "Synthetic Biology", "Design principles for engineered biological parts and systems (conceptual, non-operational)."],
  ["physiology", "Physiology", "Organ-system function and homeostasis."],
  ["cardiovascular-biology", "Cardiovascular Biology", "Heart, blood vessels, blood and lipoproteins in health and disease."],
  ["cancer-biology", "Cancer Biology", "Origins, evolution, microenvironment and progression of cancers."],
  ["plant-biology", "Plant Biology", "Plant physiology, development, genetics and environmental responses."],
  ["marine-biology", "Marine and Aquatic Biology", "Life in oceans and freshwater systems."],
  ["biophysics", "Biophysics", "Physical principles underlying biological structure and function."],
  ["metabolic-biology", "Metabolic Biology", "Cellular and organismal metabolism, energy balance and nutrition science."],
  ["aging-biology", "Biology of Ageing", "Mechanisms of ageing, senescence and longevity."],
  ["stem-cells-regeneration", "Stem Cells and Regeneration", "Pluripotency, differentiation, tissue repair and regeneration."],
  ["pharmacology-toxicology", "Pharmacology and Toxicology", "Mechanisms of drug and toxicant action (mechanistic, not clinical advice)."],
  ["microbiome-biology", "Microbiome Biology", "Host-associated and environmental microbial communities."],
  ["origin-of-life-astrobiology", "Origin of Life and Astrobiology", "Abiogenesis, early evolution and life in the universe."],
];

/** Sub-disciplines (parent_slug set). */
const SUB: [Slug, string, Slug, string][] = [
  ["vascular-biology", "Vascular Biology", "cardiovascular-biology", "Endothelium, smooth muscle, vessel wall remodelling, angiogenesis and vascular inflammation."],
  ["lipoprotein-biology", "Lipoprotein and Lipid Biology", "cardiovascular-biology", "Lipoprotein metabolism, cholesterol transport and lipid-driven pathology."],
  ["cardiac-biology", "Cardiac Biology", "cardiovascular-biology", "Cardiomyocyte biology, cardiac development, regeneration and electrophysiology."],
  ["neurodegeneration", "Neurodegeneration", "neuroscience", "Mechanisms of progressive neuronal loss and protein aggregation."],
  ["innate-immunity", "Innate Immunity", "immunology", "Pattern recognition, inflammation and myeloid cell biology."],
  ["antimicrobial-resistance", "Antimicrobial Resistance", "microbiology", "Emergence, spread and mechanisms of resistance."],
  ["protein-folding", "Protein Folding and Proteostasis", "structural-biology", "Folding landscapes, chaperones, misfolding and quality control."],
  ["tumor-microenvironment", "Tumour Microenvironment", "cancer-biology", "Stromal, immune and vascular context of tumours."],
];

export const DISCIPLINES: readonly DisciplineSeed[] = [
  ...TOP.map(([slug, name, description]) => ({ slug, name, parent_slug: null, description })),
  ...SUB.map(([slug, name, parent_slug, description]) => ({ slug, name, parent_slug, description })),
];

export const COLLECTIONS: readonly CollectionSeed[] = [
  { slug: "atherosclerosis", name: "Atherosclerosis", discipline_slug: "cardiovascular-biology", description: "Initiation, progression, plaque stability and regression of atherosclerotic lesions, lipids, inflammation and vessel wall biology." },
  { slug: "aging-hallmarks", name: "Hallmarks of Ageing", discipline_slug: "aging-biology", description: "Open questions about the causal structure of ageing." },
  { slug: "antimicrobial-resistance-frontier", name: "Antimicrobial Resistance Frontier", discipline_slug: "antimicrobial-resistance", description: "Open questions on resistance evolution and ecology." },
  { slug: "protein-folding-and-misfolding", name: "Protein Folding and Misfolding", discipline_slug: "protein-folding", description: "Folding, aggregation and quality control." },
  { slug: "origins-of-life", name: "Origins of Life", discipline_slug: "origin-of-life-astrobiology", description: "Chemical to biological transitions and early evolution." },
  { slug: "neurodegeneration-mechanisms", name: "Neurodegeneration Mechanisms", discipline_slug: "neurodegeneration", description: "Causes and spread of neurodegenerative pathology." },
  { slug: "cancer-evolution-and-metastasis", name: "Cancer Evolution and Metastasis", discipline_slug: "cancer-biology", description: "Clonal evolution, dormancy and metastatic colonisation." },
  { slug: "gene-regulation-puzzles", name: "Gene Regulation Puzzles", discipline_slug: "epigenetics-gene-regulation", description: "Open questions on regulatory logic and chromatin." },
];

export const DISCIPLINE_SLUGS: readonly Slug[] = DISCIPLINES.map((d) => d.slug);
export const COLLECTION_SLUGS: readonly Slug[] = COLLECTIONS.map((c) => c.slug);

/** Catalogue acceptance thresholds (Definition of Done, A04). */
export const CATALOGUE_TARGETS = {
  MIN_PROBLEMS: 100,
  MIN_ATHEROSCLEROSIS_VASCULAR: 20,
  MIN_DISCIPLINES_WITH_PROBLEMS: 12,
} as const;
